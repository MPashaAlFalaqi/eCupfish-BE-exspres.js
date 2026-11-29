declare module 'midtrans-client' {
  export interface SnapConfig {
    isProduction?: boolean;
    serverKey: string;
    clientKey?: string;
  }

  export interface TransactionDetails {
    order_id: string;
    gross_amount: number;
  }

  export interface ItemDetail {
    id?: string;
    price: number;
    quantity: number;
    name: string;
    category?: string;
    merchant_name?: string;
  }

  export interface CustomerDetails {
    first_name?: string;
    last_name?: string;
    email?: string;
    phone?: string;
    billing_address?: Record<string, any>;
    shipping_address?: Record<string, any>;
  }

  export interface SnapParameter {
    transaction_details: TransactionDetails;
    item_details?: ItemDetail[];
    customer_details?: CustomerDetails;
    callbacks?: {
      finish?: string;
      error?: string;
      pending?: string;
    };
    [key: string]: any;
  }

  export class Snap {
    constructor(options: SnapConfig);
    createTransaction(parameter: SnapParameter): Promise<{ token: string; redirect_url: string }>;
    createTransactionToken(parameter: SnapParameter): Promise<string>;
    createTransactionRedirectUrl(parameter: SnapParameter): Promise<string>;
    transaction: {
      status(orderId: string): Promise<any>;
      notification(notificationJson: any): Promise<any>;
      approve(orderId: string): Promise<any>;
      cancel(orderId: string): Promise<any>;
      expire(orderId: string): Promise<any>;
      refund(orderId: string, parameter?: any): Promise<any>;
    };
  }

  export class CoreApi {
    constructor(options: SnapConfig);
    charge(parameter: any): Promise<any>;
    transaction: {
      status(orderId: string): Promise<any>;
      notification(notificationJson: any): Promise<any>;
      approve(orderId: string): Promise<any>;
      cancel(orderId: string): Promise<any>;
      expire(orderId: string): Promise<any>;
      refund(orderId: string, parameter?: any): Promise<any>;
    };
  }
}
