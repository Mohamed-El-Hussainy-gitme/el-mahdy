'use client';

import React from 'react';
import { useStore } from '@/context/StoreContext';
import { OrdersManager } from '@/components/admin/OrdersManager';

export default function AdminOrdersPage() {
  const {
    orders,
    staffSession,
    products,
    masterModels,
    customers,
    staffMembers,
    updateOrderStatus,
    updateOrderItems,
    recordOrderReturn,
    addOrderDeposit,
    deleteOrder,
    assignCustomerSalesRep,
  } = useStore();

  if (!staffSession) return null;

  return (
    <OrdersManager
      orders={orders}
      staffSession={staffSession}
      products={products}
      masterModels={masterModels}
      customers={customers}
      staffMembers={staffMembers}
      onUpdateOrderStatus={updateOrderStatus}
      onUpdateOrderItems={updateOrderItems}
      onRecordOrderReturn={recordOrderReturn}
      onAddOrderDeposit={addOrderDeposit}
      onDeleteOrder={deleteOrder}
      onAssignSalesRep={assignCustomerSalesRep}
    />
  );
}
