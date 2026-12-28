/**
 * Plugin CLI command handlers.
 *
 * Handles `veyyon plugin <command>` subcommands for plugin lifecycle management.
 */

import { parsePluginId } from "@veyyon/kernel/loader/plugins/plugin-id";
import { APP_NAME, attachFaultSink, errorMessage, getProjectDir } from "@veyyon/utils";
import chalk from "chalk";
import {
	PluginManager,
	type PluginUpgradeAllEntry,
	parseSettingValue,
	validateSetting,
} from "../extensibility/plugins";
import {
	createMarketplaceManager,
	type MarketplaceManager,
	type MarketplaceUpgradeEntry,
} from "../extensibility/plugins/marketplace";
import { theme } from "../theme/theme-binding";

// =============================================================================
// Types
// =============================================================================

export type PluginAction =
	| "install"
	| "uninstall"
	| "list"
	| "link"
	| "doctor"
	| "features"
	| "config"
	| "enable"
	| "disable"
	| "marketplace"
	| "discover"
	| "upgrade";

export interface PluginCommandArgs {
	action: PluginAction;
	args: string[];
	flags: {
		json?: boolean;
		fix?: boolean;
		force?: boolean;
		dryRun?: boolean;
		local?: boolean;
		enable?: string;
		disable?: string;
		set?: string;
		scope?: "user" | "project";
	};
}

/** Canonical action list; the `plugin` command's options validation imports this. */
export const PLUGIN_ACTIONS: PluginAction[] = [
	"install",
	"uninstall",
	"list",
	"link",
	"doctor",
	"features",
	"config",
	"enable",
	"disable",
	"marketplace",
	"discover",
	"upgrade",
];

import { classifyInstallTarget } from "./classify-install-target";
import { EXIT_USAGE } from "./exit-codes";

export { classifyInstallTarget } from "./classify-install-target";

// =============================================================================
// Command Handlers
// =============================================================================

/**
 * Run a plugin command.
 */
export async function runPluginCommand(cmd: PluginCommandArgs): Promise<void> {
	// A fault a lower layer cannot throw for (a catalog entry the parser dropped, a path it could
	// not stat) reaches the operator here, since no session exists to carry it and the file log is
	// read by nobody. Several handlers exit the process, so the sink is not detached on that path.
	const detachFaultSink = attachFaultSink(fault => {
		console.error(chalk.yellow(`${theme.status.warning} ${fault.text}`));
	});
	try {
		await dispatchPluginCommand(cmd);
	} finally {
		detachFaultSink();
	}
}

async function dispatchPluginCommand(cmd: PluginCommandArgs): Promise<void> {
	const manager = new PluginManager();

	switch (cmd.action) {
		case "install":
			await handleInstall(manager, cmd.args, cmd.flags);
			break;
		case "uninstall":
			await handleUninstall(manager, cmd.args, cmd.flags);
			break;
		case "list":
			await handleList(manager, cmd.flags);
			break;
		case "link":
			await handleLink(manager, cmd.args, cmd.flags);
			break;
		case "doctor":
			await handleDoctor(manager, cmd.flags);
			break;
		case "features":
			await handleFeatures(manager, cmd.args, cmd.flags);
			break;
		case "config":
			await handleConfig(manager, cmd.args, cmd.flags);
			break;
		case "enable":
			await handleSetEnabled(manager, cmd.args, cmd.flags, true);
			break;
		case "disable":
			await handleSetEnabled(manager, cmd.args, cmd.flags, false);
			break;
		case "marketplace":
			await handleMarketplace(cmd.args, cmd.flags);
			break;
		case "discover":
			await handleDiscover(cmd.args, cmd.flags);
			break;
		case "upgrade":
			await handleUpgrade(manager, cmd.args, cmd.flags);
			break;
	}
}

// =============================================================================
// Marketplace Handlers
// =============================================================================

function makeMarketplaceManager(): Promise<MarketplaceManager> {
	return createMarketplaceManager(getProjectDir());
}

async function handleMarketplace(args: string[], _flags: PluginCommandArgs["flags"]): Promise<void> {
	const subcommand = args[0] ?? "list";
	const manager = await makeMarketplaceManager();

	switch (subcommand) {
		case "add": {
			const source = args[1];
			if (!source) {
				console.error(chalk.red(`Usage: ${APP_NAME} plugin marketplace add <source>`));
				process.exit(EXIT_USAGE);
			}
			try {
				await manager.addMarketplace(source);
				console.log(chalk.green(`${theme.status.success} Added marketplace: ${source}`));
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to add marketplace: ${errorMessage(err)}`));
				process.exit(1);
			}
			break;
		}
		case "remove":
		case "rm": {
			const name = args[1];
			if (!name) {
				console.error(chalk.red(`Usage: ${APP_NAME} plugin marketplace remove <name>`));
				process.exit(EXIT_USAGE);
			}
			try {
				await manager.removeMarketplace(name);
				console.log(chalk.green(`${theme.status.success} Removed marketplace: ${name}`));
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to remove marketplace: ${errorMessage(err)}`));
				process.exit(1);
			}
			break;
		}
		case "update": {
			try {
				const name = args[1];
				if (name) {
					await manager.updateMarketplace(name);
					console.log(chalk.green(`${theme.status.success} Updated marketplace: ${name}`));
				} else {
					const results = await manager.updateAllMarketplaces();
					console.log(chalk.green(`${theme.status.success} Updated ${results.length} marketplace(s)`));
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to update marketplace: ${errorMessage(err)}`));
				process.exit(1);
			}
			break;
		}
		default: {
			if (subcommand !== "list") {
				console.error(chalk.red(`Unknown marketplace subcommand: ${subcommand}`));
				console.error(chalk.dim("Valid subcommands: add, remove, update, list"));
				process.exit(EXIT_USAGE);
			}
			try {
				const marketplaces = await manager.listMarketplaces();
				if (marketplaces.length === 0) {
					console.log(chalk.dim("No marketplaces configured"));
					console.log(chalk.dim(`\nAdd one with: ${APP_NAME} plugin marketplace add <source>`));
					return;
				}
				console.log(chalk.bold("Configured Marketplaces:\n"));
				for (const mp of marketplaces) {
					console.log(`  ${chalk.cyan(mp.name)}  ${chalk.dim(mp.sourceUri)}`);
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to list marketplaces: ${errorMessage(err)}`));
				process.exit(1);
			}
			break;
		}
	}
}

async function handleDiscover(args: string[], _flags: PluginCommandArgs["flags"]): Promise<void> {
	const marketplace = args[0];
	const manager = await makeMarketplaceManager();
	try {
		const plugins = await manager.listAvailablePlugins(marketplace);

		if (plugins.length === 0) {
			console.log(chalk.dim(marketplace ? `No plugins found in ${marketplace}` : "No plugins available"));
			return;
		}

		console.log(chalk.bold(`Available Plugins${marketplace ? ` (${marketplace})` : ""}:\n`));
		for (const plugin of plugins) {
			console.log(`  ${chalk.cyan(plugin.name)}${plugin.version ? `@${plugin.version}` : ""}`);
			if (plugin.description) {
				console.log(chalk.dim(`    ${plugin.description}`));
			}
		}
	} catch (err) {
		console.error(chalk.red(`${theme.status.error} Failed to discover plugins: ${errorMessage(err)}`));
		process.exit(1);
	}
}

async function handleUpgrade(
	pluginManager: PluginManager,
	args: string[],
	flags: PluginCommandArgs["flags"],
): Promise<void> {
	const manager = await makeMarketplaceManager();
	let pluginId = args[0];

	// Marketplace IDs are `name@marketplace`; anything else is either a bare
	// marketplace plugin name or an npm/git-installed plugin (e.g. `ida-mcp`
	// from `github:HexRaysSA/ida-mcp#latest`, or a scoped `@scope/pkg`).
	if (pluginId && !parsePluginId(pluginId)) {
		const bareName = pluginId;
		const matching = (await manager.listInstalledPlugins()).filter(
			plugin => plugin.id.slice(0, plugin.id.lastIndexOf("@")) === bareName,
		);
		let uniqueCandidates = [...new Set(matching.map(plugin => plugin.id))];
		if (uniqueCandidates.length > 1 && flags.scope) {
			const scopedCandidates = [
				...new Set(matching.filter(plugin => plugin.scope === flags.scope).map(plugin => plugin.id)),
			];
			if (scopedCandidates.length > 0) {
				uniqueCandidates = scopedCandidates;
			}
		}
		if (uniqueCandidates.length > 1) {
			console.error(
				chalk.red(
					`${bareName} is installed from ${uniqueCandidates.length} marketplaces. Qualify it: ${uniqueCandidates.join(", ")}`,
				),
			);
			process.exit(1);
		}
		if (uniqueCandidates.length === 1) {
			pluginId = uniqueCandidates[0];
		} else {
			await upgradePackagePlugin(pluginManager, bareName, flags);
			return;
		}
	}

	let hasUpgradeFailures = false;
	try {
		if (pluginId) {
			if (flags.scope) {
				const result = await manager.upgradePlugin(pluginId, flags.scope);
				if (flags.json) {
					console.log(
						JSON.stringify({ upgraded: pluginId, scope: flags.scope, version: result.version }, null, 2),
					);
				} else {
					console.log(chalk.green(`Upgraded ${pluginId} (${flags.scope}) to ${result.version}`));
				}
			} else {
				const entries = await manager.upgradePluginAcrossScopes(pluginId);
				if (flags.json) {
					console.log(
						JSON.stringify(
							{
								upgraded: pluginId,
								entries: entries.map(entry => ({ scope: entry.scope, version: entry.version })),
							},
							null,
							2,
						),
					);
				} else {
					for (const entry of entries) {
						console.log(chalk.green(`Upgraded ${pluginId} (${entry.scope}) to ${entry.version}`));
					}
				}
			}
		} else {
			if (flags.scope) {
				console.error(
					chalk.yellow(
						`Warning: --scope is ignored when upgrading all plugins. Use '${APP_NAME} plugin upgrade <id> --scope ${flags.scope}' to target a specific plugin and scope.`,
					),
				);
			}
			const failures: Array<{
				source: "marketplace" | "npm";
				name: string;
				scope?: "user" | "project";
				error: string;
			}> = [];
			let marketplaceResults: MarketplaceUpgradeEntry[] = [];
			try {
				const marketplaceReport = await manager.upgradeAllPluginsWithReport();
				marketplaceResults = marketplaceReport.upgraded;
				for (const f of marketplaceReport.failed) {
					failures.push({ source: "marketplace", name: f.pluginId, scope: f.scope, error: f.error });
				}
			} catch (err) {
				failures.push({ source: "marketplace", name: "marketplace", error: errorMessage(err) });
			}
			let npmResults: PluginUpgradeAllEntry[] = [];
			try {
				const npmReport = await pluginManager.upgradeAll({ force: flags.force });
				npmResults = npmReport.upgraded;
				for (const f of npmReport.failed) {
					failures.push({ source: "npm", name: f.name, error: f.error });
				}
			} catch (err) {
				failures.push({ source: "npm", name: "npm", error: errorMessage(err) });
			}

			if (flags.json) {
				console.log(
					JSON.stringify(
						{
							marketplace: marketplaceResults,
							npm: npmResults.map(r => ({ name: r.name, from: r.from ?? null, to: r.to })),
							failed: failures,
						},
						null,
						2,
					),
				);
			} else if (marketplaceResults.length === 0 && npmResults.length === 0 && failures.length === 0) {
				console.log("All plugins are up to date.");
			} else {
				for (const r of marketplaceResults) {
					console.log(chalk.green(`  ${r.pluginId} (${r.scope}): ${r.from} -> ${r.to}`));
				}
				for (const r of npmResults) {
					if (r.from && r.from === r.to) {
						console.log(chalk.green(`  ${r.name}: up to date (${r.to})`));
					} else {
						console.log(chalk.green(`  ${r.name}: ${r.from ?? "unknown"} -> ${r.to}`));
					}
				}
				for (const f of failures) {
					const label = f.scope ? `${f.name} (${f.scope})` : f.name;
					console.error(chalk.red(`  ${label}: failed (${f.error})`));
				}
			}
			if (failures.length > 0) {
				hasUpgradeFailures = true;
			}
		}
	} catch (err) {
		console.error(chalk.red(`Failed to upgrade: ${errorMessage(err)}`));
		process.exit(1);
	}
	if (hasUpgradeFailures) {
		process.exit(1);
	}
}

/** Upgrade an npm/git-installed plugin in place from its recorded source. */
async function upgradePackagePlugin(
	manager: PluginManager,
	name: string,
	flags: PluginCommandArgs["flags"],
): Promise<void> {
	if (flags.scope === "project") {
		console.error(
			chalk.yellow(
				`Warning: --scope is only supported for marketplace plugins (name@marketplace). Ignoring for ${name}.`,
			),
		);
	}
	try {
		const { from, plugin } = await manager.upgrade(name, { force: flags.force });
		if (flags.json) {
			console.log(JSON.stringify({ upgraded: plugin.name, from: from ?? null, to: plugin.version }, null, 2));
		} else if (from === plugin.version) {
			console.log(chalk.green(`${plugin.name} is up to date (${plugin.version})`));
		} else {
			console.log(chalk.green(`Upgraded ${plugin.name}${from ? ` from ${from}` : ""} to ${plugin.version}`));
		}
	} catch (err) {
		console.error(chalk.red(`Failed to upgrade ${name}: ${errorMessage(err)}`));
		process.exit(1);
	}
}

async function handleInstall(
	manager: PluginManager,
	packages: string[],
	flags: { json?: boolean; force?: boolean; dryRun?: boolean; scope?: "user" | "project" },
): Promise<void> {
	if (packages.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin install <source>[features] ...`));
		console.error(chalk.dim("Examples:"));
		console.error(chalk.dim(`  ${APP_NAME} plugin install @veyyon/exa`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install name@marketplace`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install github:user/repo`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install https://github.com/user/repo#v1.0`));
		console.error(chalk.dim(`  ${APP_NAME} plugin install ./path/to/local/plugin`));
		process.exit(EXIT_USAGE);
	}

	// Build known marketplace set for classification
	const mktMgr = await makeMarketplaceManager();
	const knownMarketplaces = new Set((await mktMgr.listMarketplaces()).map(m => m.name));

	for (const spec of packages) {
		const target = classifyInstallTarget(spec, knownMarketplaces);

		if (target.type === "marketplace") {
			if (flags.dryRun) {
				// Resolve against the catalog the way the npm path resolves through bun. Echoing the
				// spec back proves nothing (#911), and this branch used to skip the check entirely:
				// a marketplace `--dry-run` fetched, extracted, wrote the cache and the registries,
				// and reported a completed install.
				const planned = await mktMgr.getPluginInfo(target.name, target.marketplace);
				if (!planned) {
					console.error(
						chalk.red(
							`${theme.status.error} Failed to install ${spec}: ${target.marketplace} lists no plugin named ${target.name}`,
						),
					);
					process.exit(1);
				}
				if (flags.json) {
					console.log(
						JSON.stringify(
							{
								dryRun: true,
								action: "install",
								name: target.name,
								marketplace: target.marketplace,
								version: planned.version,
							},
							null,
							2,
						),
					);
				} else {
					const resolved = planned.version ? `${target.name}@${planned.version}` : target.name;
					console.log(chalk.dim(`[dry-run] Would install ${resolved} from ${target.marketplace}`));
				}
				continue;
			}
			try {
				const entry = await mktMgr.installPlugin(target.name, target.marketplace, {
					force: flags.force,
					scope: flags.scope,
				});
				console.log(
					chalk.green(
						`${theme.status.success} Installed ${target.name} from ${target.marketplace} (${entry.version})`,
					),
				);
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to install ${spec}: ${errorMessage(err)}`));
				process.exit(1);
			}
			continue;
		}

		if (target.type === "local") {
			// Local paths route to link(): symlink the directory into the plugins
			// node_modules tree so source edits show up without a reinstall. Matches
			// `veyyon plugin link <path>` so users can use either verb interchangeably.
			if (flags.scope) {
				console.error(
					chalk.yellow(
						`Warning: --scope is only supported for marketplace installs (name@marketplace). Ignoring for ${spec}.`,
					),
				);
			}
			if (flags.force) {
				console.error(
					chalk.yellow(
						`Warning: --force has no effect for local path installs (link is already idempotent). Ignoring for ${spec}.`,
					),
				);
			}
			if (flags.dryRun) {
				if (flags.json) {
					console.log(JSON.stringify({ dryRun: true, action: "link", path: target.path }, null, 2));
				} else {
					console.log(chalk.dim(`[dry-run] Would link ${spec}`));
				}
				continue;
			}
			try {
				const result = await manager.link(target.path);
				if (flags.json) {
					console.log(JSON.stringify(result, null, 2));
				} else {
					console.log(chalk.green(`${theme.status.success} Linked ${result.name} from ${spec}`));
					if (result.manifest.description) {
						console.log(chalk.dim(`  ${result.manifest.description}`));
					}
				}
			} catch (err) {
				console.error(chalk.red(`${theme.status.error} Failed to install ${spec}: ${errorMessage(err)}`));
				process.exit(1);
			}
			continue;
		}

		// --scope only applies to marketplace installs; warn when it would be silently no-op'd for npm.
		if (flags.scope) {
			console.error(
				chalk.yellow(
					`Warning: --scope is only supported for marketplace installs (name@marketplace). Ignoring for ${spec}.`,
				),
			);
		}

		// npm path
		try {
			const result = await manager.install(spec, { force: flags.force, dryRun: flags.dryRun });

			if (flags.json) {
				console.log(JSON.stringify(result, null, 2));
			} else {
				if (flags.dryRun) {
					// Name the version bun resolved: the whole value of the dry run is that
					// the target was resolved, and echoing the spec back proved nothing (#911).
					const resolved = result.version ? `${result.name}@${result.version}` : result.name;
					console.log(chalk.dim(`[dry-run] Would install ${resolved}`));
				} else {
					console.log(chalk.green(`${theme.status.success} Installed ${result.name}@${result.version}`));
					if (result.enabledFeatures && result.enabledFeatures.length > 0) {
						console.log(chalk.dim(`  Features: ${result.enabledFeatures.join(", ")}`));
					}
					if (result.manifest.description) {
						console.log(chalk.dim(`  ${result.manifest.description}`));
					}
				}
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to install ${spec}: ${errorMessage(err)}`));
			process.exit(1);
		}
	}
}

function handleUninstall(manager: PluginManager, packages: string[], flags: PluginCommandArgs["flags"]): Promise<void> {
	return applyToEachPlugin(
		packages,
		flags,
		PLUGIN_LIFECYCLE_VERBS.uninstall,
		(marketplace, name) => marketplace.uninstallPlugin(name, flags.scope, { dryRun: flags.dryRun }),
		name => manager.uninstall(name, { dryRun: flags.dryRun }),
	);
}

async function handleList(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const npmPlugins = await manager.list();
	const mktMgr = await makeMarketplaceManager();
	const mktPlugins = await mktMgr.listInstalledPlugins();

	if (flags.json) {
		console.log(JSON.stringify({ npm: npmPlugins, marketplace: mktPlugins }, null, 2));
		return;
	}

	if (npmPlugins.length === 0 && mktPlugins.length === 0) {
		console.log(chalk.dim("No plugins installed"));
		console.log(chalk.dim(`\nInstall plugins with: ${APP_NAME} plugin install <package>`));
		return;
	}

	if (npmPlugins.length > 0) {
		console.log(chalk.bold("npm Plugins:\n"));
		for (const plugin of npmPlugins) {
			const status = plugin.enabled ? chalk.green(theme.status.enabled) : chalk.dim(theme.status.disabled);
			const nameVersion = `${plugin.name}@${plugin.version}`;
			console.log(`${status} ${nameVersion}`);
			if (plugin.manifest.description) {
				console.log(chalk.dim(`  ${plugin.manifest.description}`));
			}
			if (plugin.enabledFeatures && plugin.enabledFeatures.length > 0) {
				console.log(chalk.dim(`  Features: ${plugin.enabledFeatures.join(", ")}`));
			}
			if (plugin.manifest.features) {
				const availableFeatures = Object.keys(plugin.manifest.features);
				if (availableFeatures.length > 0) {
					const enabledSet = new Set(plugin.enabledFeatures ?? []);
					const featureDisplay = availableFeatures
						.map(f => (enabledSet.has(f) ? chalk.green(f) : chalk.dim(f)))
						.join(", ");
					console.log(chalk.dim(`  Available: [${featureDisplay}]`));
				}
			}
		}
	}

	if (mktPlugins.length > 0) {
		if (npmPlugins.length > 0) console.log();
		console.log(chalk.bold("Marketplace Plugins:\n"));
		for (const plugin of mktPlugins) {
			const entry = plugin.entries[0];
			const version = entry?.version ?? "unknown";
			const shadowLabel = plugin.shadowedBy ? chalk.dim(" [shadowed]") : "";
			const scopeLabel = chalk.dim(` (${plugin.scope})`);
			console.log(`  ${plugin.id} (${version})${scopeLabel}${shadowLabel}`);
		}
	}
}

async function handleLink(manager: PluginManager, paths: string[], flags: { json?: boolean }): Promise<void> {
	if (paths.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin link <path>`));
		process.exit(EXIT_USAGE);
	}

	try {
		const result = await manager.link(paths[0]);

		if (flags.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(chalk.green(`${theme.status.success} Linked ${result.name} from ${paths[0]}`));
		}
	} catch (err) {
		console.error(chalk.red(`${theme.status.error} Failed to link: ${errorMessage(err)}`));
		process.exit(1);
	}
}

async function handleDoctor(manager: PluginManager, flags: { json?: boolean; fix?: boolean }): Promise<void> {
	const checks = await manager.doctor({ fix: flags.fix });

	if (flags.json) {
		console.log(JSON.stringify(checks, null, 2));
		return;
	}

	console.log(chalk.bold("Plugin Health Check\n"));

	for (const check of checks) {
		const icon =
			check.status === "ok"
				? chalk.green(theme.status.success)
				: check.status === "warning"
					? chalk.yellow(theme.status.warning)
					: chalk.red(theme.status.error);
		console.log(`${icon} ${check.name}: ${check.message}`);
		if (check.fixed) {
			console.log(chalk.dim(`  ${theme.nav.cursor} Fixed`));
		}
	}

	const errors = checks.filter(c => c.status === "error" && !c.fixed).length;
	const warnings = checks.filter(c => c.status === "warning" && !c.fixed).length;
	const ok = checks.filter(c => c.status === "ok").length;
	const fixed = checks.filter(c => c.fixed).length;

	console.log("");
	console.log(`Summary: ${ok} ok, ${warnings} warnings, ${errors} errors${fixed > 0 ? `, ${fixed} fixed` : ""}`);

	if (errors > 0) {
		if (!flags.fix) {
			console.log(chalk.dim("\nRun with --fix to attempt automatic repair"));
		}
		process.exit(1);
	}
}

async function handleFeatures(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; enable?: string; disable?: string; set?: string },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(`Usage: ${APP_NAME} plugin features <plugin> [--enable f1,f2] [--disable f1] [--set f1,f2]`),
		);
		process.exit(EXIT_USAGE);
	}

	const pluginName = args[0];
	const plugins = await manager.list();
	const plugin = plugins.find(p => p.name === pluginName);

	if (!plugin) {
		console.error(chalk.red(`Plugin "${pluginName}" not found`));
		process.exit(1);
	}

	// Handle modifications
	if (flags.enable || flags.disable || flags.set) {
		let currentFeatures = new Set((await manager.getEnabledFeatures(pluginName)) ?? []);

		if (flags.set) {
			// --set replaces all features
			currentFeatures = new Set(
				flags.set
					.split(",")
					.map(f => f.trim())
					.filter(Boolean),
			);
		} else {
			if (flags.enable) {
				for (const f of flags.enable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.add(f);
				}
			}
			if (flags.disable) {
				for (const f of flags.disable
					.split(",")
					.map(f => f.trim())
					.filter(Boolean)) {
					currentFeatures.delete(f);
				}
			}
		}

		await manager.setEnabledFeatures(pluginName, Array.from(currentFeatures));
		console.log(chalk.green(`${theme.status.success} Updated features for ${pluginName}`));
	}

	// Display current state
	const updatedFeatures = await manager.getEnabledFeatures(pluginName);

	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					plugin: pluginName,
					enabledFeatures: updatedFeatures,
					availableFeatures: plugin.manifest.features ? Object.keys(plugin.manifest.features) : [],
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(chalk.bold(`Features for ${pluginName}:\n`));

	if (!plugin.manifest.features || Object.keys(plugin.manifest.features).length === 0) {
		console.log(chalk.dim("  No optional features available"));
		return;
	}

	const enabledSet = new Set(updatedFeatures ?? []);
	for (const [name, feat] of Object.entries(plugin.manifest.features)) {
		const enabled = enabledSet.has(name);
		const icon = enabled ? chalk.green(theme.status.enabled) : chalk.dim(theme.status.disabled);
		const defaultLabel = feat.default ? chalk.dim(" (default)") : "";
		console.log(`${icon} ${name}${defaultLabel}`);
		if (feat.description) {
			console.log(chalk.dim(`    ${feat.description}`));
		}
	}
}

async function handleConfig(
	manager: PluginManager,
	args: string[],
	flags: { json?: boolean; local?: boolean },
): Promise<void> {
	if (args.length === 0) {
		console.error(
			chalk.red(`Usage: ${APP_NAME} plugin config <list|get|set|delete|validate> <plugin> [key] [value]`),
		);
		process.exit(EXIT_USAGE);
	}

	const [subcommand, pluginName, key, ...valueArgs] = args;

	// Special case: validate doesn't need a plugin name
	if (subcommand === "validate") {
		await handleConfigValidate(manager, flags);
		return;
	}

	const CONFIG_SUBCOMMANDS = ["list", "get", "set", "delete", "validate"];
	if (!CONFIG_SUBCOMMANDS.includes(subcommand)) {
		// `plugin config <plugin>` reads as complete, so it arrived here with the
		// plugin name parsed as the subcommand and reported "Plugin name required"
		// about a name the operator had just typed.
		console.error(chalk.red(`Unknown config subcommand "${subcommand}".`));
		console.error(
			chalk.dim(`Usage: ${APP_NAME} plugin config <${CONFIG_SUBCOMMANDS.join("|")}> <plugin> [key] [value]`),
		);
		console.error(chalk.dim(`Example: ${APP_NAME} plugin config list ${subcommand}`));
		process.exit(EXIT_USAGE);
	}

	if (!pluginName) {
		console.error(chalk.red(`Plugin name required: ${APP_NAME} plugin config ${subcommand} <plugin>`));
		process.exit(EXIT_USAGE);
	}

	const plugins = await manager.list();
	const plugin = plugins.find(p => p.name === pluginName);

	if (!plugin) {
		console.error(chalk.red(`Plugin "${pluginName}" not found`));
		process.exit(1);
	}

	switch (subcommand) {
		case "list": {
			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings || {};

			if (flags.json) {
				console.log(JSON.stringify({ settings, schema }, null, 2));
				return;
			}

			console.log(chalk.bold(`Settings for ${pluginName}:\n`));

			if (Object.keys(schema).length === 0) {
				console.log(chalk.dim("  No settings defined"));
				return;
			}

			for (const [k, s] of Object.entries(schema)) {
				const value = settings[k] ?? s.default;
				const displayValue = s.secret && value ? "********" : String(value ?? chalk.dim("(not set)"));
				console.log(`  ${k}: ${displayValue}`);
				if (s.description) {
					console.log(chalk.dim(`    ${s.description}`));
				}
				if (s.env) {
					console.log(chalk.dim(`    env: ${s.env}`));
				}
			}
			break;
		}

		case "get": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			const settings = await manager.getPluginSettings(pluginName);
			const schema = plugin.manifest.settings?.[key];
			const value = settings[key] ?? schema?.default;

			if (flags.json) {
				console.log(JSON.stringify({ [key]: value }));
			} else {
				const displayValue = schema?.secret && value ? "********" : String(value ?? "(not set)");
				console.log(displayValue);
			}
			break;
		}

		case "set": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			const valueStr = valueArgs.join(" ");
			const schema = plugin.manifest.settings?.[key];

			// Parse value according to type
			let value: unknown = valueStr;
			if (schema) {
				value = parseSettingValue(valueStr, schema);

				// Validate
				const validation = validateSetting(value, schema);
				if (!validation.valid) {
					console.error(chalk.red(validation.error!));
					process.exit(1);
				}
			}

			await manager.setPluginSetting(pluginName, key, value);
			console.log(chalk.green(`${theme.status.success} Set ${key}`));
			break;
		}

		case "delete": {
			if (!key) {
				console.error(chalk.red("Key required"));
				process.exit(1);
			}

			await manager.deletePluginSetting(pluginName, key);
			console.log(chalk.green(`${theme.status.success} Deleted ${key}`));
			break;
		}

		default:
			console.error(chalk.red(`Unknown config subcommand: ${subcommand}`));
			console.error(chalk.dim("Valid subcommands: list, get, set, delete, validate"));
			process.exit(EXIT_USAGE);
	}
}

async function handleConfigValidate(manager: PluginManager, flags: { json?: boolean }): Promise<void> {
	const plugins = await manager.list();
	const results: Array<{ plugin: string; key: string; error: string }> = [];

	for (const plugin of plugins) {
		const settings = await manager.getPluginSettings(plugin.name);
		const schema = plugin.manifest.settings || {};

		for (const [key, s] of Object.entries(schema)) {
			const value = settings[key];
			if (value !== undefined) {
				const validation = validateSetting(value, s);
				if (!validation.valid) {
					results.push({ plugin: plugin.name, key, error: validation.error! });
				}
			}
		}
	}

	if (flags.json) {
		console.log(JSON.stringify({ valid: results.length === 0, errors: results }, null, 2));
		return;
	}

	if (results.length === 0) {
		console.log(chalk.green(`${theme.status.success} All settings valid`));
	} else {
		for (const { plugin, key, error } of results) {
			console.log(chalk.red(`${theme.status.error} ${plugin}.${key}: ${errorMessage(error)}`));
		}
		process.exit(1);
	}
}

function handleSetEnabled(
	manager: PluginManager,
	plugins: string[],
	flags: { json?: boolean; scope?: "user" | "project" },
	enabled: boolean,
): Promise<void> {
	return applyToEachPlugin(
		plugins,
		flags,
		enabled ? PLUGIN_LIFECYCLE_VERBS.enable : PLUGIN_LIFECYCLE_VERBS.disable,
		(marketplace, name) => marketplace.setPluginEnabled(name, enabled, flags.scope),
		name => manager.setEnabled(name, enabled),
	);
}

/** One lifecycle verb as its usage line, success line, failure line and `--json` record print it. */
interface PluginVerb {
	action: string;
	operand: "package" | "plugin";
	done: string;
	jsonKey: string;
}

/** Every lifecycle verb that acts on installed plugins by name, keyed by its subcommand. */
export const PLUGIN_LIFECYCLE_VERBS = {
	uninstall: { action: "uninstall", operand: "package", done: "Uninstalled", jsonKey: "uninstalled" },
	enable: { action: "enable", operand: "plugin", done: "Enabled", jsonKey: "enabled" },
	disable: { action: "disable", operand: "plugin", done: "Disabled", jsonKey: "disabled" },
} as const satisfies Partial<Record<PluginAction, PluginVerb>>;

/**
 * Apply one lifecycle verb to each named plugin and print each outcome in the requested format.
 *
 * A name in the installed marketplace registry (`name@marketplace`) goes to `onMarketplace`; any
 * other name is an npm or linked plugin and goes to `onNpm`. The registry is read directly, so a
 * plugin whose marketplace entry was removed from `marketplaces.json` later still resolves. The
 * first failure exits 1.
 */
async function applyToEachPlugin(
	names: string[],
	flags: { json?: boolean; dryRun?: boolean },
	verb: PluginVerb,
	onMarketplace: (marketplace: MarketplaceManager, name: string) => Promise<unknown>,
	onNpm: (name: string) => Promise<unknown>,
): Promise<void> {
	if (names.length === 0) {
		console.error(chalk.red(`Usage: ${APP_NAME} plugin ${verb.action} <${verb.operand}> ...`));
		process.exit(EXIT_USAGE);
	}

	const marketplace = await makeMarketplaceManager();
	const installed = new Set((await marketplace.listInstalledPlugins()).map(p => p.id));

	for (const name of names) {
		try {
			if (installed.has(name)) await onMarketplace(marketplace, name);
			else await onNpm(name);
			if (verb.action === "uninstall" && flags.dryRun) {
				console.log(
					flags.json
						? JSON.stringify({ dryRun: true, action: verb.action, name })
						: chalk.dim(`[dry-run] Would uninstall ${name}`),
				);
			} else if (flags.json) {
				console.log(JSON.stringify({ [verb.jsonKey]: name }));
			} else {
				console.log(chalk.green(`${theme.status.success} ${verb.done} ${name}`));
			}
		} catch (err) {
			console.error(chalk.red(`${theme.status.error} Failed to ${verb.action} ${name}: ${errorMessage(err)}`));
			process.exit(1);
		}
	}
}

// =============================================================================
// Help
// =============================================================================
