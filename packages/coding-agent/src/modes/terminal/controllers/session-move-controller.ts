/**
 * `/move` and session directory relocation: the path picker overlay, target-directory confirmation,
 * settings flush and BTW migration gate, session relocation, and persistent-cd working-directory
 * adoption from `!` bash commands.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type OverlayHandle, Spacer, Text } from "@veyyon/tui";
import { directoryExists, errorMessage } from "@veyyon/utils";
import type { BashResult } from "../../../exec/bash-executor";
import { theme } from "../../../theme/theme-binding";
import { resolveToCwd, stripOuterDoubleQuotes } from "../../../tools/core/path-utils";
import { MoveOverlay, type MoveOverlayResult } from "../components/selectors/move-overlay";
import type { CommandControllerContext } from "./command-controller";

export class SessionMoveController {
	readonly #ctx: CommandControllerContext;

	constructor(ctx: CommandControllerContext) {
		this.#ctx = ctx;
	}

	/**
	 * `/move` — relocate the current session to a different directory.
	 *
	 * With no `targetPath` (TUI only), opens an autocomplete overlay so a directory
	 * can be picked or typed. With a `targetPath`, resolves it directly. If the
	 * target directory does not exist, asks whether to create it. The active session
	 * file and artifacts move into the target directory's session bucket so `/resume`
	 * from that directory can find it.
	 */
	async handleMove(targetPath?: string): Promise<void> {
		if (this.#ctx.session.isStreaming) {
			this.#ctx.showWarning("Wait for the current response to finish or abort it before moving.");
			return;
		}

		let input: string | undefined = targetPath?.trim() || undefined;

		// No argument in TUI mode: open the path autocomplete overlay.
		if (!input) {
			const result = await this.#showMoveOverlay();
			if (!result) return; // cancelled
			input = result.directory;
		}

		const unquoted = stripOuterDoubleQuotes(input);
		if (!unquoted) {
			this.#ctx.showError("Usage: /move <path>");
			return;
		}

		const cwd = this.#ctx.sessionManager.getCwd();
		const resolvedPath = resolveToCwd(unquoted, cwd);

		const moved = await this.withSessionMove(async () => {
			if (!(await this.#ensureMoveTarget(resolvedPath))) return false;
			return this.relocateSession(resolvedPath);
		});

		if (moved) {
			this.#ctx.present([
				new Spacer(1),
				new Text(`${theme.fg("accent", `${theme.status.success} Moved to ${resolvedPath}`)}`, 1, 1),
			]);
		}
	}

	/** Save source settings before acquiring the gate for the complete relocation operation. */
	async withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		try {
			await this.#ctx.settings.flush();
		} catch (err) {
			this.#ctx.showError(`Failed to save settings: ${errorMessage(err)}`);
			return false;
		}

		if (this.#ctx.withBtwSessionMove) {
			return this.#ctx.withBtwSessionMove(operation);
		}
		return operation();
	}

	/** Relocate only while `withSessionMove` holds the BTW gate; false means no successful move. */
	async relocateSession(resolvedPath: string): Promise<boolean> {
		if (resolvedPath === path.resolve(this.#ctx.sessionManager.getCwd())) return false;

		// AgentSession owns storage, runtime re-scoping, rollback and the cwd_changed event. The
		// event drives applyCwdChange, so this controller only refreshes terminal-only state.
		try {
			await this.#ctx.session.moveToCwd(resolvedPath);
		} catch (err) {
			this.#ctx.showError(`Move failed: ${errorMessage(err)}`);
			return false;
		}

		this.#ctx.updateEditorBorderColor();
		await this.#ctx.reloadTodos();
		return true;
	}

	/** Adopt the final directory reported by a persistent `cd` shell command when it points to a new directory. */
	async applyBashResultCwd(result: BashResult): Promise<boolean> {
		if (result.cancelled || result.exitCode !== 0 || !result.workingDir) return false;
		if (!path.isAbsolute(result.workingDir)) return false;

		const resolvedPath = path.resolve(result.workingDir);
		if (resolvedPath === path.resolve(this.#ctx.sessionManager.getCwd())) return false;

		let isDirectory = false;
		try {
			isDirectory = (await fs.stat(resolvedPath)).isDirectory();
		} catch {
			isDirectory = false;
		}
		if (!isDirectory) return false;

		return this.relocateSession(resolvedPath);
	}

	/**
	 * Floating ModalShell card for the `/move` path picker, hosted fullscreen
	 * (like the extensions dashboard / copy picker) so the transcript stays
	 * visible around it and SGR mouse tracking is enabled for its lifetime.
	 */
	#showMoveOverlay(): Promise<MoveOverlayResult | undefined> {
		const { promise, resolve } = Promise.withResolvers<MoveOverlayResult | undefined>();
		let overlayHandle: OverlayHandle | undefined;
		let closed = false;
		const overlay = new MoveOverlay(this.#ctx.sessionManager.getCwd(), result => {
			if (closed) return;
			closed = true;
			overlayHandle?.hide();
			// The suggestion band lives on the shared clock; hiding the overlay does not tell
			// it that, and a band still travelling would keep asking for frames.
			overlay.dispose();
			this.#ctx.focusActiveEditorArea();
			this.#ctx.ui.requestRender();
			resolve(result);
		});
		overlay.setOnRequestRender(() => this.#ctx.ui.requestRender());
		overlayHandle = this.#ctx.ui.showOverlay(overlay, {
			anchor: "top-left",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			fullscreen: true,
		});
		this.#ctx.ui.setFocus(overlay);
		this.#ctx.ui.requestRender();
		return promise;
	}

	/**
	 * Whether `resolvedPath` is a directory the session can move into. A missing directory is created once the
	 * "Create directory?" prompt is confirmed, and only when its parent exists; a `false` result has already been
	 * reported, except a declined prompt.
	 */
	async #ensureMoveTarget(resolvedPath: string): Promise<boolean> {
		if (await directoryExists(resolvedPath)) return true;
		const name = path.basename(resolvedPath);
		if (!(await directoryExists(path.dirname(resolvedPath)))) {
			this.#ctx.showError(`Cannot create "${name}": parent directory does not exist`);
			return false;
		}
		if (!(await this.#ctx.showHookConfirm("Create directory?", `"${name}" does not exist. Create it?`))) return false;
		try {
			await fs.mkdir(resolvedPath, { recursive: true });
			return true;
		} catch (err) {
			this.#ctx.showError(`Failed to create directory: ${errorMessage(err)}`);
			return false;
		}
	}
}
