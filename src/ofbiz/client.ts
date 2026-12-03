/**
 * Thin client for the OFBiz REST module (hot-deploy/rest, mounted at /rest/suprabhat).
 *
 * The agent never talks to OFBiz directly: tools call this client, and this client
 * returns small, trimmed objects so we do not waste LLM tokens on large payloads.
 *
 * - MockOfbizClient: in-memory sample data, so the bot runs without an OFBiz server.
 * - LiveOfbizClient: calls the real REST endpoints (RetailerApiServices.java).
 */
import type { Settings } from '../config.js';
import { formatRupees, toPaise } from './money.js';

/** Raised when OFBiz returns an error. The message is safe to show the model. */
export class OfbizError extends Error {
  override name = 'OfbizError';
}

export interface OrderLine {
  productId: string;
  quantity: number;
}

export interface Product {
  product_id: string;
  name: string;
  unit_price: string;
  [key: string]: unknown;
}

export type Row = Record<string, string | number | boolean | null>;

export interface OfbizClient {
  getRetailer(tenantId: string, retailerId: string): Promise<Row>;
  listProducts(tenantId: string, retailerId: string): Promise<Product[]>;
  recentOrders(tenantId: string, retailerId: string, month: Date): Promise<Row[]>;
  outstandingBalance(tenantId: string, retailerId: string, month: Date): Promise<Row>;
  placeOrder(
    tenantId: string,
    retailerId: string,
    lines: OrderLine[],
    deliveryDate: string,
    idempotencyKey: string,
  ): Promise<Row>;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];

/** OFBiz services parse months with SimpleDateFormat("dd-MMMM-yyyy"), e.g. 01-December-2026. */
export function monthParam(d: Date): string {
  return `01-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
}

// --------------------------------------------------------------------------- mock

const MOCK_PRODUCTS: Product[] = [
  { product_id: 'TM500', name: 'Toned Milk 500 ml', unit_price: '27.00' },
  { product_id: 'TM1L', name: 'Toned Milk 1 L', unit_price: '54.00' },
  { product_id: 'FCM500', name: 'Full Cream Milk 500 ml', unit_price: '34.00' },
  { product_id: 'CURD500', name: 'Curd 500 g', unit_price: '35.00' },
  { product_id: 'GHEE1L', name: 'Ghee 1 L', unit_price: '650.00' },
];

/** Sample data for demos and tests. One tenant 'demo', one retailer 'R1001'. */
export class MockOfbizClient implements OfbizClient {
  /** idempotency key -> order */
  readonly orders = new Map<string, Row>();
  private seq = 1042;

  private check(tenantId: string, retailerId: string): void {
    if (tenantId !== 'demo' || retailerId !== 'R1001') {
      throw new OfbizError(`Retailer ${retailerId} not found in tenant ${tenantId}`);
    }
  }

  async getRetailer(tenantId: string, retailerId: string): Promise<Row> {
    this.check(tenantId, retailerId);
    return { retailer_id: retailerId, name: 'Sri Lakshmi Stores', route: 'Route 7', language: 'en' };
  }

  async listProducts(tenantId: string, retailerId: string): Promise<Product[]> {
    this.check(tenantId, retailerId);
    return MOCK_PRODUCTS.map((p) => ({ ...p }));
  }

  async recentOrders(tenantId: string, retailerId: string, _month: Date): Promise<Row[]> {
    this.check(tenantId, retailerId);
    const sample: Row = { order_id: 'SO-1031', date: '2026-12-01', total: '1350.00', status: 'Delivered' };
    return [sample, ...[...this.orders.values()].map((o) => ({
      order_id: o.order_id ?? null, date: o.delivery_date ?? null, total: o.total ?? null, status: o.status ?? null,
    }))];
  }

  async outstandingBalance(tenantId: string, retailerId: string, month: Date): Promise<Row> {
    this.check(tenantId, retailerId);
    return { month: monthParam(month), net_amount_due: '12450.00', currency: 'INR' };
  }

  async placeOrder(tenantId: string, retailerId: string, lines: OrderLine[], deliveryDate: string,
    idempotencyKey: string): Promise<Row> {
    this.check(tenantId, retailerId);
    const existing = this.orders.get(idempotencyKey);
    if (existing) return existing; // repeated Confirm or webhook re-delivery
    const prices = new Map(MOCK_PRODUCTS.map((p) => [p.product_id, toPaise(p.unit_price)]));
    const unknown = lines.filter((l) => !prices.has(l.productId)).map((l) => l.productId);
    if (unknown.length) throw new OfbizError(`Unknown product ids: ${unknown.join(', ')}`);
    const total = lines.reduce((sum, l) => sum + prices.get(l.productId)! * BigInt(l.quantity), 0n);
    const order: Row = {
      order_id: `SO-${this.seq++}`,
      delivery_date: deliveryDate,
      total: formatRupees(total),
      status: 'Created',
    };
    this.orders.set(idempotencyKey, order);
    return order;
  }
}

// --------------------------------------------------------------------------- live

/**
 * Calls hot-deploy/rest with a service account. OFBiz expects login.username /
 * login.password / tenantId as query params on every call (see RetailerApiServices).
 */
export class LiveOfbizClient implements OfbizClient {
  constructor(
    private readonly baseUrl: string,
    private readonly username: string,
    private readonly password: string,
    private readonly timeoutMs = 20000,
  ) {}

  private async get(path: string, tenantId: string, params: Record<string, string>): Promise<any> {
    const url = new URL(this.baseUrl.replace(/\/$/, '') + path);
    const query = { 'login.username': this.username, 'login.password': this.password, tenantId, ...params };
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let resp: Response;
    try {
      resp = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new OfbizError(`OFBiz is not reachable (${(err as Error).name})`);
    }
    if (resp.status !== 200) throw new OfbizError(`OFBiz ${path} returned HTTP ${resp.status}`);
    const data = await resp.json();
    if (data && typeof data === 'object' && data.responseMessage === 'error') {
      throw new OfbizError(String(data.errorMessage || 'OFBiz returned an error'));
    }
    return data;
  }

  async getRetailer(tenantId: string, retailerId: string): Promise<Row> {
    // getRetailerDetails prefixes "01-" itself, so it wants "MMMM-yyyy".
    const now = new Date();
    const data = await this.get('/getRetailerDetails', tenantId, {
      retailerId, indentDate: `${MONTHS[now.getMonth()]}-${now.getFullYear()}`,
    });
    return { retailer_id: retailerId, ...trim(data) };
  }

  async listProducts(tenantId: string, retailerId: string): Promise<Product[]> {
    const data = await this.get('/getRetailerProducts', tenantId, { retailerId });
    const rows: unknown[] = data.productDetailsList ?? [];
    return rows.slice(0, 60).map((r) => trim(r) as unknown as Product);
  }

  async recentOrders(tenantId: string, retailerId: string, month: Date): Promise<Row[]> {
    const data = await this.get('/getFacilityOrders', tenantId, {
      facilityId: retailerId, selectedMonth: monthParam(month),
    });
    const rows: unknown[] = data.ordersResult ?? [];
    return rows.slice(-10).map(trim);
  }

  async outstandingBalance(tenantId: string, retailerId: string, month: Date): Promise<Row> {
    const data = await this.get('/getRetailerPartyLedger', tenantId, {
      retailerId, selectedMonth: monthParam(month),
    });
    return { month: monthParam(month), net_amount_due: data.NetAmount ?? null, currency: 'INR' };
  }

  async placeOrder(): Promise<Row> {
    // TODO: wire to the shopping-cart APIs (ShoppingCartRestAPIs.java):
    //   POST /suprabhat/V2/shoppingcart/addingProductsToCart
    //   POST /suprabhat/V2/shoppingcart/createOrderAndInvoiceForCartItems
    // and make OFBiz honour the idempotency key before enabling this in production.
    throw new OfbizError('Placing orders through live OFBiz is not wired yet in this sample');
  }
}

/** Keep only scalar fields (and at most maxFields) so tool results stay small. */
export function trim(row: unknown, maxFields = 12): Row {
  if (!row || typeof row !== 'object') return {};
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (Object.keys(out).length >= maxFields) break;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v as Row[string];
  }
  return out;
}

export function buildClient(settings: Settings): OfbizClient {
  if (settings.CHATBOT_OFBIZ_MODE === 'live') {
    return new LiveOfbizClient(settings.CHATBOT_OFBIZ_BASE_URL, settings.CHATBOT_OFBIZ_USERNAME,
      settings.CHATBOT_OFBIZ_PASSWORD, settings.CHATBOT_OFBIZ_TIMEOUT_MS);
  }
  return new MockOfbizClient();
}
