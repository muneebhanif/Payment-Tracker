// @ts-nocheck
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

async function getAuthenticatedUser(ctx: any, token: string) {
  const session = await ctx.db
    .query("sessions")
    .withIndex("by_token", (q: any) => q.eq("token", token))
    .first();
  if (!session || session.expiresAt < Date.now()) {
    throw new Error("Unauthorized: Invalid or expired session");
  }
  const user = await ctx.db.get(session.userId);
  if (!user || !user.isActive) {
    throw new Error("Unauthorized: User not found");
  }
  return user;
}

function clean(val?: string) {
  const s = (val || "").trim();
  return s.length ? s : undefined;
}

export const getCarSales = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUser(ctx, args.token);
    const sales = await ctx.db
      .query("carSales")
      .withIndex("by_userId", (q: any) => q.eq("userId", user._id))
      .collect();
    return sales.sort((a: any, b: any) => b.saleDate - a.saleDate || b.createdAt - a.createdAt);
  },
});

export const getCarSale = query({
  args: { token: v.string(), saleId: v.id("carSales") },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUser(ctx, args.token);
    const sale = await ctx.db.get(args.saleId);
    if (!sale || sale.userId !== user._id) {
      throw new Error("Sale not found or access denied");
    }
    const debtor = sale.debtorId ? await ctx.db.get(sale.debtorId) : null;
    return { ...sale, debtor };
  },
});

export const getCarSalesSummary = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUser(ctx, args.token);
    const sales = await ctx.db
      .query("carSales")
      .withIndex("by_userId", (q: any) => q.eq("userId", user._id))
      .collect();

    const debtorIds = [...new Set(sales.map((s: any) => s.debtorId).filter(Boolean))];
    const debtors = await Promise.all(debtorIds.map((id: any) => ctx.db.get(id)));
    const outstanding = debtors
      .filter(Boolean)
      .reduce((sum: number, d: any) => sum + (d.totalOwed || 0), 0);

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const monthSales = sales.filter((s: any) => s.saleDate >= monthStart);

    return {
      totalSales: sales.length,
      totalRevenue: sales.reduce((sum: number, s: any) => sum + s.salePrice, 0),
      monthCount: monthSales.length,
      monthRevenue: monthSales.reduce((sum: number, s: any) => sum + s.salePrice, 0),
      outstanding,
    };
  },
});

export const createCarSale = mutation({
  args: {
    token: v.string(),
    // Either link an existing car-sales debtor or create one from the customer details
    debtorId: v.optional(v.id("debtors")),
    customerName: v.string(),
    customerPhone: v.optional(v.string()),
    customerEmail: v.optional(v.string()),
    customerAddress: v.optional(v.string()),
    make: v.string(),
    model: v.string(),
    year: v.optional(v.number()),
    registration: v.optional(v.string()),
    vin: v.optional(v.string()),
    mileage: v.optional(v.number()),
    color: v.optional(v.string()),
    salePrice: v.number(),
    deposit: v.optional(v.number()),
    paymentMethod: v.optional(v.string()),
    saleDate: v.number(),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUser(ctx, args.token);

    const customerName = args.customerName.trim();
    if (customerName.length < 1 || customerName.length > 100) {
      throw new Error("Customer name must be between 1 and 100 characters");
    }
    const make = args.make.trim();
    const model = args.model.trim();
    if (!make || !model) {
      throw new Error("Vehicle make and model are required");
    }
    if (args.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.customerEmail)) {
      throw new Error("Invalid email address");
    }
    if (args.salePrice <= 0) {
      throw new Error("Sale price must be greater than zero");
    }
    const deposit = args.deposit || 0;
    if (deposit < 0) {
      throw new Error("Deposit cannot be negative");
    }
    if (deposit > args.salePrice) {
      throw new Error("Deposit cannot exceed the sale price");
    }

    const balanceDue = Math.round((args.salePrice - deposit) * 100) / 100;
    const now = Date.now();
    const email = clean(args.customerEmail)?.toLowerCase();

    // Resolve the debtor record for this customer
    let debtorId = args.debtorId;
    if (debtorId) {
      const existing = await ctx.db.get(debtorId);
      if (!existing || existing.userId !== user._id) {
        throw new Error("Debtor not found or access denied");
      }
    } else if (balanceDue > 0) {
      debtorId = await ctx.db.insert("debtors", {
        userId: user._id,
        name: customerName,
        phone: clean(args.customerPhone),
        email,
        notes: clean(args.customerAddress),
        totalOwed: 0,
        status: "cleared",
        category: "car_sales",
        createdAt: now,
        updatedAt: now,
      });
    }

    const vehicleLabel = [args.year, make, model].filter(Boolean).join(" ");
    const regLabel = clean(args.registration) ? ` (${args.registration.trim().toUpperCase()})` : "";

    // Invoice numbers run sequentially per user and year: INV-YYYY-0001
    const year = new Date(args.saleDate).getFullYear();
    const existingSales = await ctx.db
      .query("carSales")
      .withIndex("by_userId", (q: any) => q.eq("userId", user._id))
      .collect();
    const prefix = `INV-${year}-`;
    const highest = existingSales.reduce((max: number, s: any) => {
      if (!s.invoiceNumber?.startsWith(prefix)) return max;
      const n = parseInt(s.invoiceNumber.slice(prefix.length), 10);
      return Number.isNaN(n) ? max : Math.max(max, n);
    }, 0);
    const invoiceNumber = `${prefix}${String(highest + 1).padStart(4, "0")}`;

    const saleId = await ctx.db.insert("carSales", {
      userId: user._id,
      debtorId,
      invoiceNumber,
      customerName,
      customerPhone: clean(args.customerPhone),
      customerEmail: email,
      customerAddress: clean(args.customerAddress),
      make,
      model,
      year: args.year,
      registration: clean(args.registration)?.toUpperCase(),
      vin: clean(args.vin)?.toUpperCase(),
      mileage: args.mileage,
      color: clean(args.color),
      salePrice: args.salePrice,
      deposit,
      balanceDue,
      paymentMethod: clean(args.paymentMethod),
      saleDate: args.saleDate,
      notes: clean(args.notes),
      createdAt: now,
    });

    // Post the outstanding balance to the customer's ledger
    if (debtorId && balanceDue > 0) {
      const debtor = await ctx.db.get(debtorId);
      const newBalance = Math.round((debtor.totalOwed + balanceDue) * 100) / 100;
      await ctx.db.insert("debtTransactions", {
        userId: user._id,
        debtorId,
        type: "given",
        amount: balanceDue,
        description: `Car sale ${invoiceNumber} – ${vehicleLabel}${regLabel}`,
        date: args.saleDate,
        createdAt: now,
        runningBalance: newBalance,
      });
      await ctx.db.patch(debtorId, {
        totalOwed: newBalance,
        status: "active",
        updatedAt: now,
      });
    }

    return { saleId, debtorId, invoiceNumber };
  },
});

export const deleteCarSale = mutation({
  args: { token: v.string(), saleId: v.id("carSales") },
  handler: async (ctx, args) => {
    const user = await getAuthenticatedUser(ctx, args.token);
    const sale = await ctx.db.get(args.saleId);
    if (!sale || sale.userId !== user._id) {
      throw new Error("Sale not found or access denied");
    }

    // Reverse the outstanding balance this sale added to the customer's ledger
    if (sale.debtorId) {
      const transactions = await ctx.db
        .query("debtTransactions")
        .withIndex("by_debtorId", (q: any) => q.eq("debtorId", sale.debtorId))
        .collect();
      const ledgerEntry = transactions.find(
        (t: any) => t.type === "given" && (t.description || "").startsWith(`Car sale ${sale.invoiceNumber}`)
      );

      const debtor = await ctx.db.get(sale.debtorId);
      if (debtor && ledgerEntry) {
        const newBalance = Math.max(
          0,
          Math.round((debtor.totalOwed - ledgerEntry.amount) * 100) / 100
        );
        const hasPayments = transactions.some((t: any) => t.type === "returned");
        await ctx.db.patch(sale.debtorId, {
          totalOwed: newBalance,
          status: newBalance === 0 ? "cleared" : hasPayments ? "partial" : "active",
          updatedAt: Date.now(),
        });
        await ctx.db.delete(ledgerEntry._id);
      }
    }

    await ctx.db.delete(args.saleId);
    return { success: true };
  },
});
