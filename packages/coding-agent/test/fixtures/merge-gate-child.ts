import { createPublicKey } from "node:crypto";
import { createInterface } from "node:readline";
import { createMergeGateVerifier } from "../../src/session/merge-gate-ticket";

// The test supplies a fresh public pin in place of an installed, protected key.
const [, , pin, repository, matchHeadCommit] = process.argv;
const publicKey = createPublicKey({ key: Buffer.from(pin!, "hex"), type: "spki", format: "der" });
const verifier = createMergeGateVerifier(publicKey, { repository: repository!, matchHeadCommit: matchHeadCommit! });
process.stdout.write(`${verifier.challenge}\n`);
for await (const line of createInterface({ input: process.stdin })) {
	const ticket = JSON.parse(line);
	process.stdout.write(`${JSON.stringify([verifier.verify(ticket), verifier.verify(ticket)])}\n`);
	break;
}
