import { asc, count, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { roundTo } from '@qw/core';
import type { AppDb } from '../db/index.js';
import { customerFollowups, customers, products } from '../db/schema.js';
import { hasPermission, type AppEnv } from '../lib/http.js';
import { listQuoteSummaries } from '../services/quotes.js';
import { getScopedOwnerIds } from '../services/rbac.js';

export function registerDashboardRoutes(app: Hono<AppEnv>, db: AppDb): void {
  app.get('/api/dashboard', (c) => {
    const user = c.get('user');
    const canViewQuotes = hasPermission(user, 'quotes.view');
    const canViewCost = hasPermission(user, 'quotes.cost.view');
    const canViewCustomers = hasPermission(user, 'customers.view');
    const canViewProducts = hasPermission(user, 'products.view');
    const scopeIds = getScopedOwnerIds(db, user);

    const productCount = canViewProducts
      ? (db.select({ n: count() }).from(products).where(eq(products.active, true)).get()?.n ?? 0)
      : 0;
    const customerRows = canViewCustomers
      ? db.select({ id: customers.id, name: customers.name, ownerId: customers.ownerId }).from(customers).where(eq(customers.active, true)).all()
      : [];
    const scopedCustomers = canViewCustomers
      ? (scopeIds === null ? customerRows : customerRows.filter((row) => row.ownerId !== null && scopeIds.includes(row.ownerId)))
      : [];
    const scopedCustomerIds = scopedCustomers.map((row) => row.id);
    const customerCount = scopedCustomers.length;
    const summaries = canViewQuotes ? listQuoteSummaries(db, user) : [];

    const now = new Date();
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const monthQuotes = summaries.filter((q) => String(q.createdAt).startsWith(monthPrefix));
    const monthAmount = roundTo(
      monthQuotes.reduce((sum, q) => sum + Number(q.totalAmount ?? 0), 0),
      2,
    );

    const stats: Record<string, number> = {
      products: productCount,
      customers: customerCount,
      quotes: summaries.length,
      drafts: summaries.filter((q) => q.status === 'draft').length,
      monthQuotes: monthQuotes.length,
      monthAmount,
    };
    if (canViewQuotes && canViewCost) {
      stats.monthProfit = roundTo(
        monthQuotes.reduce((sum, q) => sum + Number(q.totalProfit ?? 0), 0),
        2,
      );
    }

    const upcomingFollowups = canViewCustomers && scopedCustomerIds.length > 0
      ? db
          .select({
            id: customerFollowups.id,
            content: customerFollowups.content,
            nextFollowAt: customerFollowups.nextFollowAt,
            customerId: customerFollowups.customerId,
            customerName: customers.name,
          })
          .from(customerFollowups)
          .leftJoin(customers, eq(customerFollowups.customerId, customers.id))
          .where(inArray(customerFollowups.customerId, scopedCustomerIds))
          .orderBy(asc(customerFollowups.nextFollowAt))
          .all()
          .filter((row) => row.nextFollowAt !== null)
          .slice(0, 5)
      : [];

    return c.json({
      stats,
      recentQuotes: summaries.slice(0, 5),
      upcomingFollowups,
    });
  });
}
