# Product

VietOMS: an omnichannel order management system for Vietnamese online sellers. It collects orders from marketplaces (Shopee, TikTok Shop, Lazada) and manual channels, tracks stock across warehouses, ships through local carriers (GHN, GHTK, VTP) and reconciles COD cash. Staff work in a web back office (English and Vietnamese).

## Features

One row per feature; Summary ≤ 300 characters: what it does, main screens, main APIs. The planner reads this table first and opens a spec only when relevant.

| Feature | Summary | Spec | Status |
|---|---|---|---|
| Sign-in and accounts | JWT login, register, profile, password and organization settings; roles Owner, Manager, Order staff, Warehouse staff, Accountant. Screens: login, /profile. API: /auth/*. (api auth module, LoginView, ProfileView) | none | done |
| Dashboard and analytics | KPI cards and analytics of orders and revenue. Screen: /dashboard. API: GET /orders/summary, GET /finance/analytics. (KpiCards, AnalyticsView) | none | done |
| Order management | List, filter, view and create orders from any channel; move them through the status flow (New to Delivered/Returned/Cancelled) with history. Screen: /orders. API: /orders. (orders module, OrdersView, CreateOrderModal) | none | done |
| Marketplace channels | Connect Shopee/TikTok/Lazada shops (encrypted tokens), map listings, sync orders and push inventory via BullMQ jobs, receive webhooks, view and retry sync logs. Screen: /channels. API: /channels, /webhooks/*. (channels module) | none | done |
| Inventory and warehouses | Products, variants, per-warehouse stock levels, stock adjustment; warehouse list and route preview. Screen: /inventory. API: /products, /warehouses. (products, warehouses modules, InventoryView) | none | done |
| Fulfillment and shipping | Connect carriers GHN/GHTK/VTP, shipping estimate, waybills, shipments, picking list, tracking events via carrier webhooks. Screen: /fulfillment. API: /shipping, /webhooks/ghn,ghtk,vtp. (shipping module, FulfillmentView) | none | done |
| COD reconciliation | Import carrier COD statements, match them to orders, settle, export MISA CSV for accounting. Screen: /cod. API: /finance/reconciliations, /finance/export/misa-csv. (finance module, CodReconciliationView) | none | done |
| Customers | Customer list. Screen: /customers. API: GET /customers. (customers module, CustomersView) | none | done |
| Operations and notifications | Operations screen for sync and notification activity; ZNS message sending and log. Screen: /operations. API: /notifications. (notifications module, OperationsView) | none | done |
| Vietnam address data | Province, district and ward lookup for order addresses. API: /locations/*. (locations module, useVnLocations) | none | done |
| Localization | UI in English and Vietnamese via next-intl with a language switcher. (apps/web/messages, LanguageSwitcher) | none | done |
