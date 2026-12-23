import { http, HttpResponse } from 'msw';

export const handlers = [
  // /receipt/SDA-pending and /receipt/SDA-missing show those states; any other
  // id is a completed payment.
  http.get('*/api/receipts/:id', ({ params }) => {
    const receiptId = params.id.startsWith('SDA-') ? params.id : `SDA-${params.id}`;
    if (receiptId === 'SDA-missing') {
      return HttpResponse.json({ success: false, message: 'Receipt not found' }, { status: 404 });
    }
    const pending = receiptId === 'SDA-pending';
    const hash = '3389e9f0f1a65f19736cacf544c2e825313e8447f569233bb8db39aa607c8889';
    return HttpResponse.json({
      success: true,
      message: 'Receipt verified successfully',
      data: {
        receipt: {
          receiptId,
          transactionId: receiptId.slice(4),
          transactionHash: pending ? 'pending' : hash,
          asset: 'USDC',
          amount: '25.50',
          fee: '0.0000100',
          status: pending ? 'processing' : 'success',
          timestamp: '2026-01-05T10:00:00.000Z',
          sender: '+234******0001',
          recipient: '+233*****4567',
          receiptUrl: pending
            ? `https://send-am-web.vercel.app/receipt/${receiptId}`
            : `https://stellar.expert/explorer/testnet/tx/${hash}`,
          metadata: { rail: 'stellar', memo: null, memoType: null, network: null, assetIssuer: null },
        },
      },
    });
  }),
  http.get('*/api/compliance/onboarding', () => {
    return HttpResponse.json({
      success: true,
      data: {
        stage: 'in_progress',
        percentComplete: 67,
        checkpoints: [
          {
            id: 'account_created',
            label: 'Account created',
            description: 'Your WhatsApp account is registered.',
            complete: true,
          },
          {
            id: 'wallet_ready',
            label: 'Wallet ready',
            description: 'Your Stellar wallet has been funded and is ready to send and receive.',
            complete: true,
          },
          {
            id: 'pin_set',
            label: 'PIN set',
            description: 'A 4-digit PIN protects your payment confirmations.',
            complete: true,
          },
          {
            id: 'kyc_started',
            label: 'Identity verification started',
            description: 'You have initiated the identity verification process.',
            complete: true,
          },
          {
            id: 'kyc_approved',
            label: 'Identity verified',
            description: 'Your identity has been verified and your payment limits have been upgraded.',
            complete: false,
          },
          {
            id: 'account_active',
            label: 'Account in good standing',
            description: 'Your account has no compliance or security holds.',
            complete: true,
          },
        ],
        nextStep: {
          action: 'await_review',
          message: "Your identity verification is under review. We'll notify you when it's approved.",
        },
        blockers: [],
        kyc: { status: 'pending', tier: 0, sanctionsStatus: 'cleared' },
        wallet: {
          publicKey: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFDAGOROTMPGQW5BCW5AZ',
          funded: true,
          fundingState: 'succeeded',
          trustlineState: 'succeeded',
          network: 'testnet',
        },
        accountActive: true,
        computedAt: '2026-01-05T10:00:00.000Z',
      },
    });
  }),
];
