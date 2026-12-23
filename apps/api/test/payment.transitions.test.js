const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  PAYMENT_STATUSES,
  PAYMENT_TRANSITIONS,
  PaymentTransitionError,
  isValidPaymentTransition,
  validatePaymentTransition,
  transitionPaymentState,
} = require('../src/payment/payment.transitions');

describe('Payment State Machine Matrix', () => {
  test('all payment statuses are defined in PAYMENT_STATUSES', () => {
    assert.ok(Array.isArray(PAYMENT_STATUSES));
    assert.ok(PAYMENT_STATUSES.includes('processing'));
    assert.ok(PAYMENT_STATUSES.includes('pending'));
    assert.ok(PAYMENT_STATUSES.includes('success'));
    assert.ok(PAYMENT_STATUSES.includes('failed'));
    assert.ok(PAYMENT_STATUSES.includes('expired'));
    assert.ok(PAYMENT_STATUSES.includes('cancelled'));
    assert.ok(PAYMENT_STATUSES.includes('resolved'));
    assert.ok(PAYMENT_STATUSES.includes('escalated'));
  });

  test('valid forward transitions for processing state', () => {
    assert.ok(isValidPaymentTransition('processing', 'pending'));
    assert.ok(isValidPaymentTransition('processing', 'success'));
    assert.ok(isValidPaymentTransition('processing', 'failed'));
    assert.ok(isValidPaymentTransition('processing', 'cancelled'));
  });

  test('valid forward transitions for pending state', () => {
    assert.ok(isValidPaymentTransition('pending', 'success'));
    assert.ok(isValidPaymentTransition('pending', 'failed'));
    assert.ok(isValidPaymentTransition('pending', 'expired'));
    assert.ok(isValidPaymentTransition('pending', 'escalated'));
    assert.ok(isValidPaymentTransition('pending', 'resolved'));
    assert.ok(isValidPaymentTransition('pending', 'cancelled'));
  });

  test('terminal states allow no outgoing transitions to other states', () => {
    assert.equal(isValidPaymentTransition('success', 'failed'), false);
    assert.equal(isValidPaymentTransition('success', 'processing'), false);
    assert.equal(isValidPaymentTransition('cancelled', 'success'), false);
    assert.equal(isValidPaymentTransition('resolved', 'processing'), false);
  });

  test('idempotent same-state check returns true', () => {
    assert.ok(isValidPaymentTransition('success', 'success'));
    assert.ok(isValidPaymentTransition('pending', 'pending'));
  });

  test('validatePaymentTransition throws for invalid target status', () => {
    assert.throws(
      () => validatePaymentTransition('processing', 'non_existent_status'),
      (err) => err instanceof PaymentTransitionError && err.code === 'INVALID_STATUS'
    );
  });

  test('validatePaymentTransition throws for disallowed transition', () => {
    assert.throws(
      () => validatePaymentTransition('success', 'failed'),
      (err) => err instanceof PaymentTransitionError && err.code === 'INVALID_TRANSITION'
    );
  });
});

describe('transitionPaymentState (Compare-And-Set & Actor Audit)', () => {
  const createMockDb = (initialTx) => {
    let currentRecord = { ...initialTx };
    return {
      get record() {
        return currentRecord;
      },
      transaction: {
        findUnique: async ({ where }) => {
          if (where.id === currentRecord.id) return { ...currentRecord };
          return null;
        },
        updateMany: async ({ where, data }) => {
          if (where.id !== currentRecord.id) return { count: 0 };
          const statusCond = where.status;
          let matches = false;
          if (typeof statusCond === 'string') {
            matches = currentRecord.status === statusCond;
          } else if (statusCond && Array.isArray(statusCond.in)) {
            matches = statusCond.in.includes(currentRecord.status);
          }
          if (!matches) return { count: 0 };

          currentRecord = {
            ...currentRecord,
            ...data,
            metadata: {
              ...(currentRecord.metadata || {}),
              ...(data.metadata || {}),
            },
          };
          return { count: 1 };
        },
      },
    };
  };

  test('successfully transitions state and records actor and stateHistory', async () => {
    const mockDb = createMockDb({
      id: 'tx_100',
      status: 'processing',
      metadata: {},
    });

    const result = await transitionPaymentState({
      db: mockDb,
      transactionId: 'tx_100',
      fromState: 'processing',
      toState: 'pending',
      actor: { type: 'user', id: 'user_42' },
      reason: 'Submitted to network',
      extraData: { txHash: '0x123' },
    });

    assert.equal(result.status, 'pending');
    assert.equal(result.txHash, '0x123');
    assert.ok(Array.isArray(result.metadata.stateHistory));
    assert.equal(result.metadata.stateHistory.length, 1);
    assert.equal(result.metadata.stateHistory[0].from, 'processing');
    assert.equal(result.metadata.stateHistory[0].to, 'pending');
    assert.equal(result.metadata.stateHistory[0].actor.type, 'user');
    assert.equal(result.metadata.stateHistory[0].actor.id, 'user_42');
    assert.equal(result.metadata.stateHistory[0].reason, 'Submitted to network');
  });

  test('throws STALE_TRANSITION error if current status does not match expected fromState', async () => {
    const mockDb = createMockDb({
      id: 'tx_101',
      status: 'success', // Already settled!
      metadata: {},
    });

    await assert.rejects(
      async () => {
        await transitionPaymentState({
          db: mockDb,
          transactionId: 'tx_101',
          fromState: 'pending',
          toState: 'failed',
          actor: { type: 'system', id: 'reconciler' },
        });
      },
      (err) => err instanceof PaymentTransitionError && (err.code === 'INVALID_TRANSITION' || err.code === 'STALE_TRANSITION')
    );
  });

  test('throws CONCURRENCY_CONFLICT if updateMany returns count: 0 (CAS race)', async () => {
    const mockDb = {
      transaction: {
        findUnique: async () => ({ id: 'tx_102', status: 'pending', metadata: {} }),
        updateMany: async () => ({ count: 0 }), // Simulate concurrent modification between findUnique & updateMany
      },
    };

    await assert.rejects(
      async () => {
        await transitionPaymentState({
          db: mockDb,
          transactionId: 'tx_102',
          fromState: 'pending',
          toState: 'success',
          actor: { type: 'system', id: 'reconciler' },
        });
      },
      (err) => err instanceof PaymentTransitionError && err.code === 'CONCURRENCY_CONFLICT'
    );
  });
});

// Written out by hand rather than derived from PAYMENT_TRANSITIONS, so that
// loosening the production matrix fails here instead of silently passing.
//
// Issue #1127 names map to stored statuses as follows:
//   COMPLETED -> success, REFUNDED -> reversed, CANCELLED -> cancelled.
const EXPECTED_TRANSITIONS = {
  processing: ['pending', 'success', 'failed', 'cancelled', 'reversed'],
  pending: ['success', 'failed', 'expired', 'escalated', 'resolved', 'cancelled', 'processing', 'reversed'],
  escalated: ['processing', 'resolved', 'failed', 'success', 'reversed'],
  failed: ['processing', 'reversed'],
  expired: ['processing'],
  success: ['reversed'], // Settled: the only way out is a reversal.
  cancelled: [],
  resolved: [],
  reversed: [],
};
const EXPECTED_STATUSES = Object.keys(EXPECTED_TRANSITIONS);
const TERMINAL_STATUSES = ['cancelled', 'resolved', 'reversed'];

const assertIllegalTransition = (err, from, to) => {
  assert.ok(err instanceof PaymentTransitionError);
  assert.equal(err.name, 'PaymentTransitionError');
  assert.equal(err.code, 'INVALID_TRANSITION');
  assert.equal(err.statusCode, 400);
  assert.deepEqual(err.details, { currentStatus: from, targetStatus: to });
  const allowed = EXPECTED_TRANSITIONS[from].join(', ') || 'none (terminal state)';
  assert.equal(
    err.message,
    `Cannot transition payment from "${from}" to "${to}". Allowed next states: ${allowed}`
  );
  return true;
};

describe('Exhaustive (from, to) transition matrix (#1127)', () => {
  test('the expected matrix covers every production status', () => {
    assert.deepEqual([...PAYMENT_STATUSES].sort(), [...EXPECTED_STATUSES].sort());
    assert.deepEqual(Object.keys(PAYMENT_TRANSITIONS).sort(), [...EXPECTED_STATUSES].sort());
  });

  for (const from of EXPECTED_STATUSES) {
    for (const to of EXPECTED_STATUSES) {
      const allowed = from === to || EXPECTED_TRANSITIONS[from].includes(to);

      test(`${from} -> ${to} is ${allowed ? 'allowed' : 'rejected'}`, async () => {
        assert.equal(isValidPaymentTransition(from, to), allowed);

        if (allowed) {
          assert.doesNotThrow(() => validatePaymentTransition(from, to));
          return;
        }

        assert.throws(
          () => validatePaymentTransition(from, to),
          (err) => assertIllegalTransition(err, from, to)
        );

        // The write path must reject it too, before touching the row.
        let writes = 0;
        const write = async () => {
          writes += 1;
          return { count: 1 };
        };
        const db = {
          transaction: {
            findUnique: async () => ({ id: 'tx_matrix', status: from, metadata: {} }),
            updateMany: write,
            update: write,
          },
        };
        await assert.rejects(
          transitionPaymentState({ db, transactionId: 'tx_matrix', fromState: from, toState: to }),
          (err) => assertIllegalTransition(err, from, to)
        );
        assert.equal(writes, 0);
      });
    }
  }

  for (const from of TERMINAL_STATUSES) {
    test(`terminal state ${from} has zero outgoing transitions`, () => {
      assert.deepEqual(PAYMENT_TRANSITIONS[from], []);
      const reachable = PAYMENT_STATUSES.filter((to) => to !== from && isValidPaymentTransition(from, to));
      assert.deepEqual(reachable, []);
    });
  }

  test('success can only be reversed, never returned to an active or failed state', () => {
    const reachable = PAYMENT_STATUSES.filter((to) => to !== 'success' && isValidPaymentTransition('success', to));
    assert.deepEqual(reachable, ['reversed']);
  });

  for (const from of EXPECTED_STATUSES) {
    test(`${from} -> unknown status is rejected with INVALID_STATUS`, () => {
      assert.throws(
        () => validatePaymentTransition(from, 'not_a_status'),
        (err) => {
          assert.ok(err instanceof PaymentTransitionError);
          assert.equal(err.code, 'INVALID_STATUS');
          assert.match(err.message, /Invalid payment status "not_a_status"/);
          assert.deepEqual(err.details, { currentStatus: from, targetStatus: 'not_a_status' });
          return true;
        }
      );
    });
  }

  test('unknown current status is rejected for every target', () => {
    for (const to of EXPECTED_STATUSES) {
      assert.throws(
        () => validatePaymentTransition('not_a_status', to),
        (err) => err instanceof PaymentTransitionError && err.code === 'INVALID_TRANSITION'
      );
    }
  });
});
