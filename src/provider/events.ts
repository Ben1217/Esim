import { buildSignature } from './signature.js';

/** Builders for signed provider webhook bodies (docs §7.2, §7.4). Used by tests and the demo. */

export interface IssuedEsim {
  idempotencyKey: string;
  orderNo: string;
  channelOrderNo: string;
  iccid: string;
  qrCode: string;
}

function sign<T extends Record<string, unknown>>(body: T, secret: string): T & { sign: string } {
  return { ...body, sign: buildSignature(body, secret) };
}

export function buildIssuedEvent(esim: IssuedEsim, secret: string, timestamp = new Date()) {
  return sign(
    {
      code: '0000',
      msg: 'success',
      timestamp: timestamp.toISOString(),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: esim.idempotencyKey,
        orderInfo: {
          orderNo: esim.orderNo,
          channelOrderNo: esim.channelOrderNo,
          iccid: esim.iccid,
          qrCode: esim.qrCode,
          orderType: 'DAILY',
        },
      },
    },
    secret,
  );
}

/** A failed issue: non-0000 top-level code, e.g. 5044 (no card available). */
export function buildIssueFailedEvent(
  input: { idempotencyKey: string; channelOrderNo: string; code?: string },
  secret: string,
  timestamp = new Date(),
) {
  return sign(
    {
      code: input.code ?? '5044',
      msg: 'no card available',
      timestamp: timestamp.toISOString(),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: input.idempotencyKey,
        orderInfo: { channelOrderNo: input.channelOrderNo },
      },
    },
    secret,
  );
}

export function buildOrderStatusEvent(
  input: { orderNo: string; channelOrderNo: string; iccid: string; orderStatus: string; at: Date },
  secret: string,
) {
  return sign(
    {
      code: '0000',
      msg: 'success',
      timestamp: input.at.toISOString(),
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [
          {
            orderNo: input.orderNo,
            channelOrderNo: input.channelOrderNo,
            iccid: input.iccid,
            orderStatus: input.orderStatus,
            statusChangeTime: input.at.toISOString(),
          },
        ],
      },
    },
    secret,
  );
}
