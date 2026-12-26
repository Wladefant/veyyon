import { describe, expect, it } from "bun:test";
import { isUsageLimit } from "@veyyon/ai/error/flags";
import { parseRateLimitReason } from "@veyyon/ai/error/rate-limit";

describe("Simplified Chinese quota errors", () => {
	for (const message of [
		"您的账户额度不足",
		"额度耗尽",
		"今日配额已用完",
		"余额不足，请充值",
		"已达到今日调用上限",
		"403 订阅额度不足或未配置订阅",
		"点数不足",
		"积分不足",
		"免费额度已用完",
		"达到额度上限",
		"达到每月免费请求次数上限",
		"达到套餐使用上限",
		"达到账户配额上限",
	]) {
		it(`rotates credentials for ${message}`, () => {
			expect(parseRateLimitReason(message)).toBe("QUOTA_EXHAUSTED");
			expect(isUsageLimit(message)).toBe(true);
		});
	}

	for (const message of [
		"请求过于频繁，请稍后重试",
		"频率限制",
		"已达到每分钟请求上限",
		"达到上限",
		"每分钟请求数达到上限",
		"每秒请求频率达到上限",
		"并发数达到上限",
		"上下文长度达到上限",
		"最大 token 数达到上限",
	]) {
		it(`excludes ${message} from quota exhaustion`, () => {
			expect(parseRateLimitReason(message)).not.toBe("QUOTA_EXHAUSTED");
			expect(isUsageLimit(message)).toBe(false);
		});
	}
});
