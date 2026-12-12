// Stand-in for the external executable in CI. The stock-binary probe runs separately.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const env = process.env;
if (
	process.argv.slice(2).join(" ") !== "auth-gateway stdio" ||
	env.PI_CONFIG_DIR !== "omp-qualification" ||
	env.HOME !== process.cwd() ||
	env.PI_CODING_AGENT_DIR !== undefined ||
	env.OPENAI_API_KEY !== undefined ||
	env.OPENAI_BASE_URL !== undefined
) {
	throw new Error("Gateway fixture got a non-isolated invocation");
}
const config = join(process.cwd(), env.PI_CONFIG_DIR, "agent");
const settings = await readFile(join(config, "config.yml"), "utf8");
if (settings !== "retry:\n  modelFallback: false\n") throw new Error("Unexpected gateway settings");
const { providers } = JSON.parse(await readFile(join(config, "models.yml"), "utf8"));
if (Object.keys(providers).length !== 1) throw new Error("Expected exactly one provider");
const request = JSON.parse((await Bun.stdin.text()).trim());
const [provider, model] = request.body.model.split("/");
const { baseUrl, apiKey, models } = providers[provider];
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(baseUrl) || models.length !== 1 || models[0].id !== model) {
	throw new Error("Gateway fixture got an unexpected endpoint or model");
}
console.log(JSON.stringify({ ready: true, version: "19.4.11" }));
const direct: RequestInit = {
	method: "POST",
	redirect: "error",
	headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
	body: JSON.stringify({ ...request.body, model }),
};
// Bun accepts false to bypass HTTP_PROXY but omits it from RequestInit.
Object.assign(direct, { proxy: false });
const response = await fetch(`${baseUrl}/chat/completions`, direct);
console.log(
	JSON.stringify({
		id: request.id,
		status: response.status === 401 ? 502 : response.status,
		body: await response.json(),
	}),
);
