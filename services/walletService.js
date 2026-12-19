const mongoose = require('mongoose');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Withdrawal = require('../models/Withdrawal');
const Transaction = require('../models/Transaction');
const AuditLog = require('../models/AuditLog');

const UPI_REGEX = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9]{2,64}$/;
const DELIVERED_STATUSES = ['COMPLETED', 'SERVICE_COMPLETED', 'DELIVERED'];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function toSafeNumber(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function roundCurrency(val) {
  return Math.round(toSafeNumber(val, 0) * 100) / 100;
}

function countUniqueOrders(items) {
  return new Set(items.map((item) => String(item.bookingId || item.orderId || item.id || ''))).size;
}

function getIstDateKey(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return ist.toISOString().split('T')[0];
}

function getIstTimeLabel(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  let hours = ist.getUTCHours();
  const mins = String(ist.getUTCMinutes()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${hours}:${mins} ${ampm}`;
}

function getPeriodRangeKeys(period = 'daily', baseDateInput = null) {
  const todayKey = getIstDateKey(baseDateInput || new Date());
  const [y, m, d] = todayKey.split('-').map(Number);
  const baseUtc = new Date(Date.UTC(y, m - 1, d));

  if (period === 'weekly') {
    const startUtc = new Date(baseUtc);
    startUtc.setUTCDate(startUtc.getUTCDate() - 6);
    return {
      period: 'weekly',
      startKey: startUtc.toISOString().split('T')[0],
      endKey: todayKey,
    };
  }
  if (period === 'monthly') {
    const startKey = `${todayKey.slice(0, 7)}-01`;
    return {
      period: 'monthly',
      startKey,
      endKey: todayKey,
    };
  }
  return {
    period: 'daily',
    startKey: todayKey,
    endKey: todayKey,
  };
}

function validateUpiId(upi) {
  const clean = String(upi || '').trim();
  if (!clean) return { valid: false, message: 'UPI ID is required.' };
  if (!UPI_REGEX.test(clean)) {
    return { valid: false, message: 'Invalid UPI ID format (example: name@bank or mobile@paytm).' };
  }
  return { valid: true, upiId: clean };
}

async function resolveUserAndIdVariants(userId) {
  const idStr = String(userId || '').trim();
  const idSet = new Set();
  if (idStr) idSet.add(idStr);

  let user = null;
  if (idStr) {
    if (mongoose.Types.ObjectId.isValid(idStr)) {
      user = await User.findById(idStr)
        .select('_id role partnerId supplierId restaurantId upiId cashLimit cashInHand')
        .lean();
    }
    if (!user) {
      user = await User.findOne({
        $or: [
          { partnerId: idStr },
          { supplierId: idStr },
          { phoneNumber: idStr },
          { phone: idStr },
        ],
      })
        .select('_id role partnerId supplierId restaurantId upiId cashLimit cashInHand')
        .lean();
    }
  }

  if (user) {
    if (user._id) idSet.add(String(user._id));
    if (user.partnerId) idSet.add(String(user.partnerId));
    if (user.supplierId) idSet.add(String(user.supplierId));
    if (user.restaurantId) idSet.add(String(user.restaurantId));
  }

  const variants = [];
  for (const id of idSet) {
    variants.push(id);
    if (mongoose.Types.ObjectId.isValid(id)) {
      variants.push(new mongoose.Types.ObjectId(id));
    }
  }
  return { user, idStrings: Array.from(idSet), idVariants: variants };
}

function computeBookingEarningForRole(booking, isRider) {
  if (!booking) return 0;
  if (isRider) {
    const fbRider = toSafeNumber(booking.financialBreakdown?.riderFare, 0);
    const fbComp = toSafeNumber(booking.financialBreakdown?.riderArrivalCompensation, 0);
    if (fbRider > 0 || fbComp > 0) return roundCurrency(fbRider + fbComp);
    const directRider = toSafeNumber(booking.riderEarning, 0);
    if (directRider > 0) return roundCurrency(directRider);
    const fee = toSafeNumber(booking.deliveryFee, 0);
    if (fee > 0) return roundCurrency(fee);
    const tripPay = toSafeNumber(booking.totalTripPay || booking.deliveryCharge || booking.estimatedEarning, 0);
    if (tripPay > 0) return roundCurrency(tripPay);
    const price = toSafeNumber(booking.price || booking.totalAmount, 0);
    const subtotal = toSafeNumber(booking.subtotal, 0);
    if (price > subtotal && subtotal > 0) {
      return roundCurrency(Math.max(20, price - subtotal));
    }
    return 20;
  }

  // Supplier / Restaurant earning
  const fbNet = toSafeNumber(booking.financialBreakdown?.supplierNet, 0);
  if (fbNet > 0) return roundCurrency(fbNet);
  const fbGross = toSafeNumber(booking.financialBreakdown?.supplierGross, 0);
  const fbDed = toSafeNumber(booking.financialBreakdown?.supplierDeductions, 0);
  if (fbGross > 0) return roundCurrency(Math.max(0, fbGross - fbDed));

  const sub = toSafeNumber(booking.subtotal, 0);
  if (sub > 0) return roundCurrency(sub);

  const isFoodOrStore =
    booking.categoryName === 'Food Delivery' ||
    booking.serviceName === 'Food Delivery' ||
    Boolean(
      booking.restaurantId ||
        booking.supplierId ||
        (booking.cartItems && typeof booking.cartItems === 'object' && Object.keys(booking.cartItems).length > 0)
    );
  if (isFoodOrStore) {
    const fee = toSafeNumber(booking.deliveryFee, 0);
    return roundCurrency(Math.max(0, toSafeNumber(booking.price, 0) - fee));
  }
  return roundCurrency(toSafeNumber(booking.price, 0));
}

async function postOrderWalletTransaction({
  userId,
  bookingId,
  idempotencyKey,
  role,
  type,
  amount,
  description,
  meta = {},
}) {
  const cleanUserId = String(userId || '').trim();
  const cleanBookingId = String(bookingId || '').trim();
  const cleanKey = String(idempotencyKey || '').trim();
  const value = roundCurrency(amount);
  if (!cleanUserId || !cleanBookingId || !cleanKey || !type || !value) {
    throw new Error('Order wallet transaction requires user, booking, key, type, and non-zero amount.');
  }

  const keyMatch = { $or: [{ idempotencyKey: cleanKey }, { referenceId: cleanKey }] };
  const existing = await Transaction.findOne(keyMatch).lean();
  if (existing) {
    if (String(existing.userId) !== cleanUserId || existing.type !== type) {
      throw new Error(`Wallet idempotency key conflict for order ${cleanBookingId}.`);
    }
    return { transaction: existing, duplicate: true };
  }

  const user = await User.findById(cleanUserId)
    .select('walletBalance availableBalance pocketBalance')
    .lean();
  if (!user) {
    throw new Error(`Cannot post ${type}: wallet owner ${cleanUserId} was not found.`);
  }

  const balanceBefore = roundCurrency(
    user.walletBalance ?? user.availableBalance ?? user.pocketBalance ?? 0
  );
  let transaction;
  try {
    [transaction] = await Transaction.create([{
      userId: cleanUserId,
      bookingId: cleanBookingId,
      referenceId: cleanKey,
      idempotencyKey: cleanKey,
      role: String(role || '').toLowerCase(),
      type,
      amount: value,
      status: 'completed',
      description,
      balanceBefore,
      balanceAfter: roundCurrency(balanceBefore + value),
      meta: { ...meta, bookingId: cleanBookingId },
    }]);
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const duplicate = await Transaction.findOne(keyMatch).lean();
    if (!duplicate || String(duplicate.userId) !== cleanUserId || duplicate.type !== type) {
      throw error;
    }
    return { transaction: duplicate, duplicate: true };
  }

  const updatedUser = await User.findByIdAndUpdate(
    cleanUserId,
    {
      $inc: {
        walletBalance: value,
        availableBalance: value,
        pocketBalance: value,
        totalEarnings: value,
      },
    },
    { new: true }
  ).select('_id');
  if (!updatedUser) {
    throw new Error(`Wallet transaction ${cleanKey} was recorded but its balance could not be updated.`);
  }

  return { transaction, duplicate: false };
}

async function getAuthoritativeWalletSummary({
  userId,
  role,
  period = 'daily',
  date = null,
  startDate = null,
  endDate = null,
  session = null,
}) {
  const { user, idStrings, idVariants } = await resolveUserAndIdVariants(userId);
  const resolvedRole = String(role || user?.role || '').toLowerCase();
  const isRider = ['rider', 'delivery', 'driver', 'delivery_partner', 'provider'].includes(resolvedRole);

  const bookingQuery = {
    $or: isRider
      ? [
          { riderId: { $in: idVariants } },
          { assignedRiderId: { $in: idVariants } },
        ]
      : [
          { providerId: { $in: idVariants } },
          { restaurantId: { $in: idVariants } },
          { supplierId: { $in: idVariants } },
          { partnerId: { $in: idVariants } },
        ],
    status: { $in: DELIVERED_STATUSES },
  };

  let bookingFind = Booking.find(bookingQuery)
    .select('bookingId status serviceName categoryName restaurantId restaurantName supplierId customerName price subtotal deliveryFee riderEarning financialBreakdown cartItems completedAt deliveredAt updatedAt createdAt scheduledDate')
    .sort({ completedAt: -1, deliveredAt: -1, createdAt: -1 })
    .lean();
  if (session) bookingFind = bookingFind.session(session);

  let txFind = Transaction.find({
    userId: { $in: idVariants },
    status: 'completed',
    type: {
      $in: [
        'pocket_deposit',
        'deposit',
        'partner_deposit',
        'wallet_recharge',
        'order_accept_bonus',
        'order_accept_reversal',
        'cancellation_compensation',
        'cancellation_penalty',
      ],
    },
  })
    .select('type amount bookingId description createdAt referenceId idempotencyKey')
    .sort({ createdAt: 1 })
    .lean();
  if (session) txFind = txFind.session(session);

  let wdFind = Withdrawal.find({ userId: { $in: idVariants } }).sort({ createdAt: -1 }).lean();
  if (session) wdFind = wdFind.session(session);

  const [rawBookings, ledgerTxs, allWithdrawals] = await Promise.all([bookingFind, txFind, wdFind]);

  // Strictly deduplicate delivered bookings by bookingId / _id so an order is never counted twice
  const seenKeys = new Set();
  const deliveredBookings = [];
  const deliveredBookingIds = new Set();
  for (const b of rawBookings) {
    const k = String(b.bookingId || b._id);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      deliveredBookings.push(b);
      if (b.bookingId) deliveredBookingIds.add(String(b.bookingId));
      if (b._id) deliveredBookingIds.add(String(b._id));
    }
  }

  let totalDeposited = 0;
  let totalBonuses = 0;
  let totalCompensation = 0;
  let totalPenalty = 0;
  const acceptBonusNetByBooking = new Map();
  const seenCompBookings = new Set();
  const seenPenaltyBookings = new Set();

  for (const tx of ledgerTxs) {
    const rawAmt = toSafeNumber(tx.amount, 0);
    const bKey = String(tx.bookingId || tx.referenceId || '');
    if (tx.type === 'order_accept_bonus') {
      if (bKey) {
        const prev = acceptBonusNetByBooking.get(bKey) || 0;
        // Never allow duplicate positive accept bonus on the same bookingId
        if (prev <= 0) {
          acceptBonusNetByBooking.set(bKey, roundCurrency(prev + Math.abs(rawAmt)));
        }
      } else {
        totalBonuses += Math.abs(rawAmt);
      }
    } else if (tx.type === 'order_accept_reversal') {
      if (bKey) {
        const prev = acceptBonusNetByBooking.get(bKey) || 0;
        acceptBonusNetByBooking.set(bKey, roundCurrency(Math.max(0, prev - Math.abs(rawAmt))));
      } else {
        totalBonuses = Math.max(0, totalBonuses - Math.abs(rawAmt));
      }
    } else if (tx.type === 'cancellation_compensation') {
      if (bKey) {
        if (seenCompBookings.has(bKey)) continue;
        seenCompBookings.add(bKey);
      }
      totalCompensation += Math.abs(rawAmt);
    } else if (tx.type === 'cancellation_penalty') {
      if (bKey) {
        if (seenPenaltyBookings.has(bKey)) continue;
        seenPenaltyBookings.add(bKey);
      }
      totalPenalty += Math.abs(rawAmt);
    } else {
      totalDeposited += Math.abs(rawAmt);
    }
  }

  // Only count active un-completed accept bonuses separately; for completed orders
  // the ₹20 accept confirmation is part of the delivery fee so an order is never paid twice.
  const activeAcceptBonuses = [];
  if (isRider) {
    for (const [bKey, netAmt] of acceptBonusNetByBooking.entries()) {
      if (netAmt <= 0) continue;
      if (deliveredBookingIds.has(bKey)) continue;
      // Avoid double credit if cancellation compensation was also posted on same order
      if (seenCompBookings.has(bKey)) continue;
      totalBonuses += netAmt;
      const matchingTx = ledgerTxs.find((t) => t.type === 'order_accept_bonus' && String(t.bookingId || t.referenceId || '') === bKey);
      if (matchingTx) {
        activeAcceptBonuses.push({ ...matchingTx, netAmount: netAmt });
      }
    }
  }
  totalBonuses = roundCurrency(totalBonuses);

  let approvedWithdrawn = 0;
  let pendingWithdrawn = 0;
  for (const w of allWithdrawals) {
    const amt = toSafeNumber(w.withdrawAmount, 0);
    if (w.status === 'approved') approvedWithdrawn += amt;
    else if (w.status === 'pending') pendingWithdrawn += amt;
  }

  const totalServiceEarnings = roundCurrency(
    deliveredBookings.reduce((sum, b) => sum + computeBookingEarningForRole(b, isRider), 0)
  );
  const totalLockedOrWithdrawn = roundCurrency(approvedWithdrawn + pendingWithdrawn);
  const totalEarnings = roundCurrency(
    isRider
      ? totalServiceEarnings + totalBonuses + totalCompensation - totalPenalty
      : totalServiceEarnings - totalPenalty
  );
  const calculatedBalance = roundCurrency(
    totalServiceEarnings + totalDeposited + totalBonuses + totalCompensation - totalPenalty - totalLockedOrWithdrawn
  );
  const availableBalance = isRider ? Math.max(0, calculatedBalance) : calculatedBalance;

  // Sync User document balance fields so there is never a stale mismatch
  if (user) {
    const needsSync =
      roundCurrency(user.walletBalance) !== availableBalance ||
      roundCurrency(user.availableBalance) !== availableBalance ||
      roundCurrency(user.pocketBalance) !== availableBalance ||
      roundCurrency(user.totalEarnings) !== totalEarnings ||
      roundCurrency(user.totalWithdrawn) !== roundCurrency(approvedWithdrawn);

    if (needsSync) {
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            walletBalance: availableBalance,
            availableBalance,
            pocketBalance: availableBalance,
            totalEarnings,
            totalWithdrawn: roundCurrency(approvedWithdrawn),
          },
        },
        session ? { session } : undefined
      );
    }
  }

  // IST Daily / Weekly / Monthly summaries
  const dailyRange = getPeriodRangeKeys('daily');
  const weeklyRange = getPeriodRangeKeys('weekly');
  const monthlyRange = getPeriodRangeKeys('monthly');

  const summary = {
    daily: { amount: 0, count: 0 },
    weekly: { amount: 0, count: 0 },
    monthly: { amount: 0, count: 0 },
  };

  const normalizedEarnings = [];
  for (const b of deliveredBookings) {
    const earning = computeBookingEarningForRole(b, isRider);
    const eventTs = b.completedAt || b.deliveredAt || b.updatedAt || b.createdAt;
    const dateKey = getIstDateKey(eventTs) || (b.scheduledDate ? String(b.scheduledDate).slice(0, 10) : dailyRange.startKey);
    const timeStr = getIstTimeLabel(eventTs);

    if (dateKey === dailyRange.startKey) {
      summary.daily.amount += earning;
    }
    if (dateKey >= weeklyRange.startKey && dateKey <= weeklyRange.endKey) {
      summary.weekly.amount += earning;
    }
    if (dateKey >= monthlyRange.startKey && dateKey <= monthlyRange.endKey) {
      summary.monthly.amount += earning;
    }

    normalizedEarnings.push({
      id: b.bookingId || String(b._id),
      bookingId: b.bookingId || String(b._id),
      serviceName: isRider
        ? (b.restaurantName ? `Delivery (${b.restaurantName})` : 'Delivery Completed')
        : (b.serviceName || 'Store Order'),
      date: dateKey,
      time: timeStr,
      price: earning,
      netEarning: earning,
      customerName: b.customerName || 'Customer',
      restaurantName: b.restaurantName || '',
      status: b.status,
      createdAt: eventTs,
    });
  }

  const seenNormalizedBonus = new Set();
  const seenNormalizedComp = new Set();
  const seenNormalizedPenalty = new Set();

  for (const tx of activeAcceptBonuses) {
    const bookingId = String(tx.bookingId || tx.referenceId || tx._id || '');
    if (bookingId && seenNormalizedBonus.has(bookingId)) continue;
    if (bookingId) seenNormalizedBonus.add(bookingId);
    const amount = Math.abs(toSafeNumber(tx.netAmount ?? tx.amount, 0));
    if (!amount) continue;
    const eventTs = tx.createdAt || new Date();
    const dateKey = getIstDateKey(eventTs);
    const timeStr = getIstTimeLabel(eventTs);
    if (dateKey === dailyRange.startKey) summary.daily.amount += amount;
    if (dateKey >= weeklyRange.startKey && dateKey <= weeklyRange.endKey) summary.weekly.amount += amount;
    if (dateKey >= monthlyRange.startKey && dateKey <= monthlyRange.endKey) summary.monthly.amount += amount;
    normalizedEarnings.push({
      id: tx.idempotencyKey || tx.referenceId || String(tx._id),
      bookingId,
      serviceName: 'Order Accept Confirmation (₹20)',
      description: tx.description || 'Order Accept Confirmation (+₹20)',
      date: dateKey,
      time: timeStr,
      price: amount,
      netEarning: amount,
      customerName: 'Accepted Order',
      restaurantName: '',
      status: 'ACCEPTED',
      isOrderAcceptBonus: true,
      isCancellationCompensation: false,
      isCancellationPenalty: false,
      cancellationCompensation: 0,
      cancellationPenalty: 0,
      createdAt: eventTs,
    });
  }

  for (const tx of ledgerTxs) {
    if (!['cancellation_compensation', 'cancellation_penalty'].includes(tx.type)) continue;
    if (tx.type === 'cancellation_compensation' && !isRider) continue;
    if (tx.type === 'cancellation_penalty' && isRider) continue;

    const bookingId = String(tx.bookingId || tx.referenceId || tx._id || '');
    if (tx.type === 'cancellation_compensation') {
      if (bookingId && (seenNormalizedComp.has(bookingId) || deliveredBookingIds.has(bookingId))) continue;
      if (bookingId) seenNormalizedComp.add(bookingId);
    } else if (tx.type === 'cancellation_penalty') {
      if (bookingId && seenNormalizedPenalty.has(bookingId)) continue;
      if (bookingId) seenNormalizedPenalty.add(bookingId);
    }

    const rawAmount = toSafeNumber(tx.amount, 0);
    const amount = tx.type === 'cancellation_penalty'
      ? -Math.abs(rawAmount)
      : Math.abs(rawAmount);
    if (!amount) continue;

    const eventTs = tx.createdAt || new Date();
    const dateKey = getIstDateKey(eventTs);
    const timeStr = getIstTimeLabel(eventTs);
    const serviceName = tx.type === 'cancellation_penalty'
      ? 'Cancellation Penalty'
      : 'Cancellation Penalty Compensation';
    const description = tx.description || serviceName;

    if (dateKey === dailyRange.startKey) {
      summary.daily.amount += amount;
    }
    if (dateKey >= weeklyRange.startKey && dateKey <= weeklyRange.endKey) {
      summary.weekly.amount += amount;
    }
    if (dateKey >= monthlyRange.startKey && dateKey <= monthlyRange.endKey) {
      summary.monthly.amount += amount;
    }

    normalizedEarnings.push({
      id: tx.idempotencyKey || tx.referenceId || String(tx._id),
      bookingId,
      serviceName,
      description,
      date: dateKey,
      time: timeStr,
      price: amount,
      netEarning: amount,
      customerName: serviceName,
      restaurantName: '',
      status: 'CANCELLED',
      isOrderAcceptBonus: false,
      isCancellationCompensation: tx.type === 'cancellation_compensation',
      isCancellationPenalty: tx.type === 'cancellation_penalty',
      cancellationCompensation: tx.type === 'cancellation_compensation' ? amount : 0,
      cancellationPenalty: tx.type === 'cancellation_penalty' ? Math.abs(amount) : 0,
      createdAt: eventTs,
    });
  }

  summary.daily.amount = roundCurrency(summary.daily.amount);
  summary.weekly.amount = roundCurrency(summary.weekly.amount);
  summary.monthly.amount = roundCurrency(summary.monthly.amount);
  const dailyOrderIds = new Set();
  const weeklyOrderIds = new Set();
  const monthlyOrderIds = new Set();
  for (const earning of normalizedEarnings) {
    const orderId = String(earning.bookingId || earning.id || '');
    if (!orderId) continue;
    if (earning.date === dailyRange.startKey) dailyOrderIds.add(orderId);
    if (earning.date >= weeklyRange.startKey && earning.date <= weeklyRange.endKey) weeklyOrderIds.add(orderId);
    if (earning.date >= monthlyRange.startKey && earning.date <= monthlyRange.endKey) monthlyOrderIds.add(orderId);
  }
  summary.daily.count = dailyOrderIds.size;
  summary.weekly.count = weeklyOrderIds.size;
  summary.monthly.count = monthlyOrderIds.size;

  let filteredEarnings = normalizedEarnings;
  if (date && date !== 'All Time' && date !== 'all' && date !== 'this_month') {
    const targetKey = date === 'Today' ? dailyRange.startKey : String(date).slice(0, 10);
    filteredEarnings = normalizedEarnings.filter((e) => e.date === targetKey);
  } else if (period === 'all') {
    filteredEarnings = normalizedEarnings;
  } else if (startDate && endDate) {
    filteredEarnings = normalizedEarnings.filter((e) => e.date >= startDate && e.date <= endDate);
  } else if (period && ['daily', 'weekly', 'monthly'].includes(period)) {
    const r = getPeriodRangeKeys(period);
    filteredEarnings = normalizedEarnings.filter((e) => e.date >= r.startKey && e.date <= r.endKey);
  }

  const selectedPeriodKey = ['daily', 'weekly', 'monthly', 'all'].includes(period) ? period : 'daily';
  const selectedPeriodTotals =
    date && date !== 'All Time' && date !== 'all' && date !== 'this_month'
      ? {
          period: 'custom',
          amount: roundCurrency(filteredEarnings.reduce((s, e) => s + e.netEarning, 0)),
          count: countUniqueOrders(filteredEarnings),
        }
      : selectedPeriodKey === 'all'
        ? {
            period: 'all',
            amount: totalEarnings,
            count: countUniqueOrders(normalizedEarnings),
          }
        : {
            period: selectedPeriodKey,
            amount: summary[selectedPeriodKey].amount,
            count: summary[selectedPeriodKey].count,
          };
  const filteredServiceEarnings = filteredEarnings.filter(
    (earning) =>
      !earning.isOrderAcceptBonus &&
      !earning.isCancellationCompensation &&
      !earning.isCancellationPenalty
  );

  const formattedWithdrawals = allWithdrawals.map((w) => ({
    ...w,
    date: getIstDateKey(w.createdAt),
    time: getIstTimeLabel(w.createdAt),
  }));

  return {
    user,
    idStrings,
    idVariants,
    isRider,
    role: resolvedRole,
    availableBalance,
    pocketBalance: availableBalance,
    walletBalance: availableBalance,
    totalEarnings,
    totalServiceEarnings,
    totalDeposited: roundCurrency(totalDeposited),
    totalWithdrawn: roundCurrency(approvedWithdrawn),
    pendingWithdrawalAmount: roundCurrency(pendingWithdrawn),
    todaysEarnings: summary.daily.amount,
    periodSummary: {
      ...summary,
      selected: selectedPeriodTotals,
    },
    upiId: user?.upiId || '',
    completedServicesCount: countUniqueOrders(filteredServiceEarnings),
    averageEarning: countUniqueOrders(normalizedEarnings) ? Math.round(totalEarnings / countUniqueOrders(normalizedEarnings)) : 0,
    earningsList: filteredEarnings,
    allEarningsList: normalizedEarnings,
    withdrawals: formattedWithdrawals,
    cashLimit: user?.cashLimit !== undefined ? user.cashLimit : 1500,
    cashInHand: user?.cashInHand !== undefined ? user.cashInHand : 0,
  };
}

async function saveUserUpiId({ userId, upiId, actorRole, ipAddress = '' }) {
  const check = validateUpiId(upiId);
  if (!check.valid) {
    const err = new Error(check.message);
    err.statusCode = 400;
    throw err;
  }
  const { user } = await resolveUserAndIdVariants(userId);
  if (!user) {
    const err = new Error('User not found.');
    err.statusCode = 404;
    throw err;
  }

  const prevUpi = user.upiId || '';
  user.upiId = check.upiId;
  await user.save();

  await AuditLog.logAction({
    userId: String(user._id),
    userRole: actorRole || user.role || 'rider',
    userName: user.name || user.restaurantName || 'Partner',
    action: 'UPI_UPDATED',
    category: 'upi',
    targetType: 'User',
    targetId: String(user._id),
    details: { previousUpi: prevUpi, newUpi: check.upiId },
    ipAddress,
  });

  return { upiId: check.upiId, user };
}

async function createAtomicWithdrawal({ userId, role, upiId, requestId, ipAddress = '' }) {
  const { user, idVariants } = await resolveUserAndIdVariants(userId);
  if (!user) {
    const err = new Error('User not found.');
    err.statusCode = 404;
    throw err;
  }

  // Idempotency check
  if (requestId) {
    const existingByReq = await Withdrawal.findOne({ requestId: String(requestId) }).lean();
    if (existingByReq) {
      return { duplicate: true, withdrawal: existingByReq, availableBalance: existingByReq.balanceAfter };
    }
  }

  // Enforce one pending withdrawal per user
  const existingPending = await Withdrawal.findOne({
    userId: { $in: idVariants },
    status: 'pending',
  }).lean();
  if (existingPending) {
    const err = new Error('You already have a pending withdrawal request. Please wait for Admin approval.');
    err.statusCode = 409;
    throw err;
  }

  // Require valid saved UPI ID (or validate & save provided UPI ID)
  const effectiveUpi = String(upiId || user.upiId || '').trim();
  const upiCheck = validateUpiId(effectiveUpi);
  if (!upiCheck.valid) {
    const err = new Error('Please add a valid UPI ID before withdrawing.');
    err.statusCode = 400;
    err.code = 'UPI_REQUIRED';
    throw err;
  }

  const runWithdrawalWork = async (session = null) => {
    const summary = await getAuthoritativeWalletSummary({
      userId: String(user._id),
      role: role || user.role,
      session,
    });

    const withdrawAmount = summary.availableBalance;
    if (withdrawAmount < 1) {
      const err = new Error('Insufficient available wallet balance for withdrawal.');
      err.statusCode = 400;
      throw err;
    }

    const newBalance = 0; // Full available withdrawable balance is withdrawn
    const withdrawalDocs = await Withdrawal.create(
      [
        {
          userId: String(user._id),
          withdrawAmount,
          balanceBefore: withdrawAmount,
          balanceAfter: newBalance,
          bankDetails: `UPI ID: ${upiCheck.upiId}`,
          upiId: upiCheck.upiId,
          accountHolderName: user.name || user.restaurantName || 'Partner',
          userRole: summary.isRider ? 'rider' : (user.role || 'supplier'),
          storeName: user.restaurantName || user.businessName || user.name || null,
          storeAddress: user.businessAddress || user.address || null,
          contactNumber: user.phoneNumber || user.phone || null,
          status: 'pending',
          payoutStatus: 'unprocessed',
          paymentMode: 'UPI',
          requestId: requestId ? String(requestId) : `wd_${user._id}_${Date.now()}`,
        },
      ],
      session ? { session } : undefined
    );
    const withdrawal = withdrawalDocs[0];

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          upiId: upiCheck.upiId,
          walletBalance: newBalance,
          availableBalance: newBalance,
          pocketBalance: newBalance,
        },
      },
      session ? { session } : undefined
    );

    await Transaction.create(
      [
        {
          userId: String(user._id),
          type: 'withdrawal_payout',
          amount: -withdrawAmount,
          currency: 'INR',
          status: 'pending',
          referenceId: String(withdrawal._id),
          role: summary.isRider ? 'rider' : (user.role || 'supplier'),
          description: `Withdrawal request submitted: ₹${withdrawAmount} to ${upiCheck.upiId}`,
        },
      ],
      session ? { session } : undefined
    );

    await AuditLog.logAction({
      userId: String(user._id),
      userRole: summary.isRider ? 'rider' : (user.role || 'supplier'),
      userName: user.name || user.restaurantName || 'Partner',
      action: 'WITHDRAWAL_REQUESTED',
      category: 'payout',
      targetType: 'Withdrawal',
      targetId: String(withdrawal._id),
      details: {
        withdrawAmount,
        balanceBefore: withdrawAmount,
        balanceAfter: newBalance,
        upiId: upiCheck.upiId,
        requestId: withdrawal.requestId,
      },
      ipAddress,
    });

    return {
      duplicate: false,
      withdrawal: withdrawal.toObject(),
      availableBalance: newBalance,
      totalEarnings: summary.totalEarnings,
    };
  };

  // Use MongoDB transaction when replica set supports it; safely fall back if standalone
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await runWithdrawalWork(session);
    });
    return result;
  } catch (txErr) {
    const msg = String(txErr?.message || '');
    if (msg.includes('Transaction numbers are only allowed on a replica set') || msg.includes('transactions are not supported')) {
      return await runWithdrawalWork(null);
    }
    throw txErr;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
}

module.exports = {
  UPI_REGEX,
  DELIVERED_STATUSES,
  validateUpiId,
  getIstDateKey,
  getIstTimeLabel,
  computeBookingEarningForRole,
  postOrderWalletTransaction,
  resolveUserAndIdVariants,
  getAuthoritativeWalletSummary,
  saveUserUpiId,
  createAtomicWithdrawal,
};
