export function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	let inQuote: string | null = null;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];

		if (inQuote) {
			if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if (char === '"' || char === "'") {
			inQuote = char;
		} else if (char === " " || char === "\t") {
			if (current) {
				args.push(current);
				current = "";
			}
		} else {
			current += char;
		}
	}

	if (current) {
		args.push(current);
	}

	return args;
}

/**
 * Substitute argument placeholders in template content
 * Supports $1, $2, ... for positional args, $@ and $ARGUMENTS for all args
 *
 * Note: Replacement happens on the template string only. Argument values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");
	return content.replace(
		/\$(?:(\d+)|ARGUMENTS|@(?:\[(\d+)(?::(\d*))?\])?)/g,
		(_, position: string | undefined, startRaw: string | undefined, lengthRaw: string | undefined) => {
			if (position !== undefined) return args[Number(position) - 1] ?? "";
			if (startRaw === undefined) return allArgs;

			const start = Number(startRaw) - 1;
			if (start < 0 || start >= args.length) return "";
			if (!lengthRaw) return args.slice(start).join(" ");

			const length = Number(lengthRaw);
			if (!Number.isFinite(length) || length === 0) return "";
			return args.slice(start, start + length).join(" ");
		},
	);
}
