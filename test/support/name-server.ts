import { createSocket } from "node:dgram";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";

import ipaddr from "ipaddr.js";

const TYPES: Readonly<Record<number, AddressType>> = { 1: "A", 28: "AAAA" };
const HEADER_BYTES = 12;

export type AddressType = "A" | "AAAA";

/** An address for every name, and how long the answer takes. */
export interface NameAnswer {
  readonly address: string;
  readonly delayMs?: number;
}

export interface NameServer {
  readonly port: number;
  /** The types that were asked for, in order. */
  readonly questions: readonly (AddressType | undefined)[];
}

/** Runs `work` with a name server on loopback, which never answers for a type without an answer. */
export async function withNameServer(
  answers: Readonly<Partial<Record<AddressType, NameAnswer>>>,
  work: (server: NameServer) => Promise<void>,
): Promise<void> {
  const questions: (AddressType | undefined)[] = [];
  const closing = new AbortController();
  const socket = createSocket("udp4");
  const reply = async (query: Buffer, port: number): Promise<void> => {
    // The name ends with an empty part. The type and the class follow it, with two bytes each.
    const typeAt = query.indexOf(0, HEADER_BYTES) + 1;
    const type = TYPES[query.readUInt16BE(typeAt)];
    questions.push(type);
    const answer = type && answers[type];
    if (!answer) return;
    await setTimeout(answer.delayMs ?? 0, undefined, { signal: closing.signal });
    const address = Buffer.from(ipaddr.parse(answer.address).toByteArray());
    const header = Buffer.from(query.subarray(0, HEADER_BYTES));
    // A usual answer, with one question, one address and nothing else.
    for (const [index, value] of [0x8180, 1, 1, 0, 0].entries()) {
      header.writeUInt16BE(value, 2 + 2 * index);
    }
    // It points to the name in the question, has the type and class of it, and holds for a minute.
    const record = Buffer.from([0xc0, HEADER_BYTES, ...query.subarray(typeAt, typeAt + 4)]);
    const life = Buffer.from([0, 0, 0, 60, 0, address.length]);
    const question = query.subarray(HEADER_BYTES, typeAt + 4);
    socket.send(Buffer.concat([header, question, record, life, address]), port, "127.0.0.1");
  };
  socket.on("message", (query, { port }) => {
    reply(query, port).catch((error: unknown) => {
      if (!closing.signal.aborted) throw error;
    });
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  try {
    await work({ port: socket.address().port, questions });
  } finally {
    closing.abort();
    socket.close();
  }
}
