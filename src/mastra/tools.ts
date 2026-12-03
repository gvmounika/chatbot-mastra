/**
 * Mastra tools that call OFBiz through OfbizClient.
 *
 * Security rule: tenantId and retailerId come from the RequestContext (set by the server from
 * the authenticated caller), never from tool arguments, so the model cannot ask for another
 * retailer's data.
 */
import { createTool } from '@mastra/core/tools';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { parseIsoDate, today } from '../dates.js';
import { OfbizError, type OfbizClient } from '../ofbiz/client.js';

/** Values the server puts in the RequestContext for every turn. */
export interface ChatContext {
  tenantId: string;
  retailerId: string;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

export const orderItemSchema = z.object({
  product_id: z.string().min(1).describe('product_id exactly as returned by list_products'),
  quantity: z.number().int().min(1).max(1000).describe('number of units (packets) to order'),
});

export const placeOrderInput = z.object({
  items: z.array(orderItemSchema).min(1).max(20),
  delivery_date: isoDate
    .refine((d) => d >= today(), 'delivery_date cannot be in the past')
    .describe('delivery date, YYYY-MM-DD'),
});

export type PlaceOrderInput = z.infer<typeof placeOrderInput>;

function caller(requestContext: RequestContext<any> | undefined): ChatContext {
  const tenantId = requestContext?.get('tenantId') as string | undefined;
  const retailerId = requestContext?.get('retailerId') as string | undefined;
  if (!tenantId || !retailerId) throw new Error('tenantId and retailerId missing from request context');
  return { tenantId, retailerId };
}

/** Return OFBiz errors to the model as data so it can explain them, instead of crashing the run. */
async function safe<T>(call: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof OfbizError) return { error: err.message };
    throw err;
  }
}

export function buildTools(ofbiz: OfbizClient) {
  const get_retailer_profile = createTool({
    id: 'get_retailer_profile',
    description: "Get the current retailer's name, route and preferred language.",
    inputSchema: z.object({}),
    execute: async (_input, ctx) => {
      const { tenantId, retailerId } = caller(ctx?.requestContext);
      return safe(() => ofbiz.getRetailer(tenantId, retailerId));
    },
  });

  const list_products = createTool({
    id: 'list_products',
    description: 'List products this retailer can order, with product_id, name and unit price.',
    inputSchema: z.object({}),
    execute: async (_input, ctx) => {
      const { tenantId, retailerId } = caller(ctx?.requestContext);
      return safe(() => ofbiz.listProducts(tenantId, retailerId));
    },
  });

  const get_recent_orders = createTool({
    id: 'get_recent_orders',
    description: 'Recent orders and their status.',
    inputSchema: z.object({
      month: isoDate.optional().describe('any date in the month to look at (default: this month)'),
    }),
    execute: async ({ month }, ctx) => {
      const { tenantId, retailerId } = caller(ctx?.requestContext);
      return safe(() => ofbiz.recentOrders(tenantId, retailerId, parseIsoDate(month ?? today())));
    },
  });

  const get_outstanding_balance = createTool({
    id: 'get_outstanding_balance',
    description: 'Amount the retailer currently owes.',
    inputSchema: z.object({}),
    execute: async (_input, ctx) => {
      const { tenantId, retailerId } = caller(ctx?.requestContext);
      return safe(() => ofbiz.outstandingBalance(tenantId, retailerId, new Date()));
    },
  });

  const place_order = createTool({
    id: 'place_order',
    description: 'Place an order for delivery on delivery_date. Runs only after the user confirms.',
    inputSchema: placeOrderInput,
    // Mastra suspends the run here and waits for approveToolCall / declineToolCall.
    requireApproval: true,
    execute: async ({ items, delivery_date }, ctx) => {
      const { tenantId, retailerId } = caller(ctx?.requestContext);
      // The tool call id doubles as the idempotency key: a repeated confirm cannot double-order.
      const idempotencyKey = ctx?.agent?.toolCallId;
      if (!idempotencyKey) throw new Error('place_order must run inside an agent tool call');
      const lines = items.map((i) => ({ productId: i.product_id, quantity: i.quantity }));
      return safe(() => ofbiz.placeOrder(tenantId, retailerId, lines, delivery_date, idempotencyKey));
    },
  });

  return { get_retailer_profile, list_products, get_recent_orders, get_outstanding_balance, place_order };
}
