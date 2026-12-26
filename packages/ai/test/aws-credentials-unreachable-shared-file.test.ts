import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearAwsCredentialCache, resolveAwsCredentials } from "@veyyon/ai/providers/aws-credentials";
import { removeWithRetries } from "../../utils/src/temp";
import { AwsCredentialsError } from "../src/error";

describe("AWS shared file fallback", () => {
	const saved = new Map<string, string | undefined>();
	let dir: string;
	let config: string;

	beforeEach(async () => {
		clearAwsCredentialCache();
		for (const key of [
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SHARED_CREDENTIALS_FILE",
			"AWS_CONFIG_FILE",
			"AWS_EC2_METADATA_DISABLED",
		]) {
			saved.set(key, process.env[key]);
			delete process.env[key];
		}
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "aws-shared-"));
		config = path.join(dir, "config");
		process.env.AWS_EC2_METADATA_DISABLED = "true";
		process.env.AWS_CONFIG_FILE = config;
		process.env.AWS_SHARED_CREDENTIALS_FILE = dir;
	});

	afterEach(async () => {
		clearAwsCredentialCache();
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await removeWithRetries(dir);
	});

	test("uses config credentials when the credentials path is a directory", async () => {
		await fs.writeFile(config, "[default]\naws_access_key_id=test\naws_secret_access_key=fixture\n");
		const credentials = await resolveAwsCredentials({ profile: "default" });
		expect(credentials.accessKeyId).toBe("test");
	});

	test("reports a credential error when both paths are unreachable and IMDS is disabled", async () => {
		await fs.writeFile(config, "");
		process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(config, "credentials");
		process.env.AWS_CONFIG_FILE = dir;
		await expect(resolveAwsCredentials({ profile: "default" })).rejects.toBeInstanceOf(AwsCredentialsError);
	});
});
