import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { SqliteAuthCredentialStore } from "@veyyon/ai/auth-storage-sqlite";

test("a paid xAI key does not advertise SuperGrok without its own token", () => {
	const previousKey = process.env.XAI_API_KEY;
	const previousToken = process.env.XAI_OAUTH_TOKEN;
	const db = new Database(":memory:");
	try {
		process.env.XAI_API_KEY = crypto.randomUUID();
		delete process.env.XAI_OAUTH_TOKEN;
		const storage = new AuthStorage(new SqliteAuthCredentialStore(db));
		expect(storage.hasAuth("xai")).toBe(true);
		expect(storage.getCredentialOrigin("xai")?.kind).toBe("env");
		expect(storage.hasAuth("xai-oauth")).toBe(false);
		expect(storage.hasConcreteAuth("xai-oauth")).toBe(false);
		expect(storage.getCredentialOrigin("xai-oauth")).toBeUndefined();

		process.env.XAI_OAUTH_TOKEN = crypto.randomUUID();
		expect(storage.hasAuth("xai-oauth")).toBe(true);
		expect(storage.hasConcreteAuth("xai-oauth")).toBe(true);
		expect(storage.getCredentialOrigin("xai-oauth")?.kind).toBe("env");
	} finally {
		if (previousKey === undefined) delete process.env.XAI_API_KEY;
		else process.env.XAI_API_KEY = previousKey;
		if (previousToken === undefined) delete process.env.XAI_OAUTH_TOKEN;
		else process.env.XAI_OAUTH_TOKEN = previousToken;
		db.close();
	}
});
