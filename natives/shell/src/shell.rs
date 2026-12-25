//! Runtime-agnostic brush shell execution.

#[cfg(windows)]
use std::collections::HashSet;
use std::{
	collections::HashMap,
	fs,
	io::{self, Write},
	str,
	sync::Arc,
	time::Duration,
};

use anyhow::{Error, Result};
use brush_builtins::{BuiltinSet, default_builtins};
use brush_core::{
	ExecutionContext, ExecutionControlFlow, ExecutionExitCode, ExecutionParameters, ExecutionResult,
	ProcessGroupPolicy, ProfileLoadBehavior, RcLoadBehavior, Shell as BrushShell, ShellValue,
	ShellVariable, SourceInfo, SpawnObserver, builtins,
	env::EnvironmentScope,
	openfiles::{self, OpenFile, OpenFiles},
};
use bytes::Bytes;
use clap::Parser;
use flume::Sender;
#[cfg(not(any(unix, windows)))]
use tokio::io::AsyncReadExt as _;
use tokio::{sync::Mutex as TokioMutex, time};
use tokio_util::sync::CancellationToken;

#[cfg(windows)]
use crate::windows::configure_windows_session_cancellable;
use crate::{
	cancel::{AbortReason, AbortToken, CancelToken},
	cpu_budget::{self, BudgetGroup},
	minimizer,
	output_decode::{OutputDecoder, decode_bytes},
	process,
};

struct ShellSessionCore {
	shell: BrushShell,
	#[cfg(all(test, windows))]
	drain_pauses: std::collections::VecDeque<(
		tokio::sync::oneshot::Sender<()>,
		tokio::sync::oneshot::Receiver<()>,
	)>,
}

/// Active and retained Windows runs, in session-lock acquisition order.
/// The cancellation bridge can take earlier registries without that lock.
#[cfg(windows)]
type WindowsSessionRuns = parking_lot::Mutex<Vec<Arc<process::SpawnRegistry>>>;

#[derive(Clone, Default)]
struct ShellAbortState(Arc<TokioMutex<Option<AbortToken>>>);

impl ShellAbortState {
	async fn set(&self, abort_token: AbortToken) {
		*self.0.lock().await = Some(abort_token);
	}

	async fn clear(&self) {
		*self.0.lock().await = None;
	}

	async fn abort(&self) {
		let abort_token = self.0.lock().await.clone();
		if let Some(abort_token) = abort_token {
			abort_token.abort(AbortReason::Signal);
		}
	}
}

fn shell_working_dir_matches(shell: &BrushShell, cwd: &str) -> bool {
	let requested = std::path::Path::new(cwd);
	if !requested.is_absolute() {
		return false;
	}
	let current = shell.working_dir();
	current == requested
}

fn set_shell_working_dir_if_changed(shell: &mut BrushShell, cwd: &str) -> Result<()> {
	if shell_working_dir_matches(shell, cwd) {
		return Ok(());
	}
	shell
		.set_working_dir(cwd)
		.map_err(|err| Error::msg(format!("Failed to set cwd: {err}")))
}

#[derive(Clone)]
struct ShellConfig {
	session_env:   Option<HashMap<String, String>>,
	snapshot_path: Option<String>,
	minimizer:     Option<minimizer::MinimizerConfig>,
}

#[derive(Debug, Clone, Default)]
pub struct ShellOptions {
	pub session_env:   Option<HashMap<String, String>>,
	pub snapshot_path: Option<String>,
	pub minimizer:     Option<minimizer::MinimizerOptions>,
}

struct ShellRunConfig {
	command:       String,
	cwd:           Option<String>,
	env:           Option<HashMap<String, String>>,
	minimizer:     Option<minimizer::MinimizerConfig>,
	/// Session CPU budget name (see session/cpu-limit.ts). Every external
	/// child of this run joins the matching budget group, when one is live.
	cpu_budget_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ShellRunOptions {
	pub command:       String,
	pub cwd:           Option<String>,
	pub env:           Option<HashMap<String, String>>,
	pub timeout_ms:    Option<u32>,
	/// Session CPU budget name; every external child of this run joins the
	/// matching budget group, when one is live.
	pub cpu_budget_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MinimizerResult {
	pub filter:        String,
	pub text:          String,
	pub original_text: String,
	pub input_bytes:   u32,
	pub output_bytes:  u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ShellRunResult {
	pub exit_code:         Option<i32>,
	/// The signal that killed the command, when it died from one.
	///
	/// `exit_code` keeps bash's `128 + signal` form, which cannot be told apart
	/// from a command that called `exit(137)` itself. This reports the raw
	/// signal so callers can distinguish an out-of-memory kill from an ordinary
	/// failure.
	pub signal:            Option<i32>,
	pub cancelled:         bool,
	pub timed_out:         bool,
	/// Whether output capture stopped before EOF.
	pub output_incomplete: bool,
	/// Retained raw output prefix, present only for incomplete buffered capture.
	pub captured_output:   Option<String>,
	pub minimized:         Option<MinimizerResult>,
	pub working_dir:       Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ShellExecuteOptions {
	pub command:       String,
	pub cwd:           Option<String>,
	pub env:           Option<HashMap<String, String>>,
	pub session_env:   Option<HashMap<String, String>>,
	pub timeout_ms:    Option<u32>,
	pub snapshot_path: Option<String>,
	pub minimizer:     Option<minimizer::MinimizerOptions>,
	/// Session CPU budget name; every external child of this run joins the
	/// matching budget group, when one is live.
	pub cpu_budget_id: Option<String>,
}

pub type ShellExecuteResult = ShellRunResult;

pub struct Shell {
	session:     Arc<TokioMutex<Option<ShellSessionCore>>>,
	abort_state: ShellAbortState,
	config:      ShellConfig,
	#[cfg(windows)]
	windows_runs: Arc<WindowsSessionRuns>,
}

impl Shell {
	#[must_use]
	pub fn new(options: Option<ShellOptions>) -> Self {
		let config = match options {
			None => ShellConfig { session_env: None, snapshot_path: None, minimizer: None },
			Some(opt) => {
				let minimizer = opt
					.minimizer
					.as_ref()
					.map(minimizer::MinimizerConfig::from_options);
				ShellConfig {
					session_env: opt.session_env,
					snapshot_path: opt.snapshot_path,
					minimizer,
				}
			},
		};
		Self {
			session: Arc::new(TokioMutex::new(None)),
			abort_state: ShellAbortState::default(),
			config,
			#[cfg(windows)]
			windows_runs: Arc::default(),
		}
	}

	pub async fn run(
		&self,
		options: ShellRunOptions,
		on_chunk: Option<Sender<String>>,
		cancel_token: CancelToken,
	) -> Result<ShellRunResult> {
		self
			.run_with_spawn_registry(
				options,
				on_chunk,
				cancel_token,
				Arc::new(process::SpawnRegistry::new()),
			)
			.await
	}

	/// Run with the per-call process registry owned by the native bridge.
	pub async fn run_with_spawn_registry(
		&self,
		options: ShellRunOptions,
		on_chunk: Option<Sender<String>>,
		mut cancel_token: CancelToken,
		spawn_registry: Arc<process::SpawnRegistry>,
	) -> Result<ShellRunResult> {
		let run_config = ShellRunConfig {
			command:       options.command,
			cwd:           options.cwd,
			env:           options.env,
			minimizer:     self.config.minimizer.clone(),
			cpu_budget_id: options.cpu_budget_id,
		};
		run_shell_session(
			self.session.clone(),
			self.abort_state.clone(),
			self.config.clone(),
			run_config,
			on_chunk,
			&mut cancel_token,
			spawn_registry,
			#[cfg(windows)]
			self.windows_runs.clone(),
		)
		.await
	}

	pub async fn abort(&self) {
		self.abort_state.abort().await;
	}

	/// Number of live background jobs (running `&`/`nohup` children) tracked by
	/// the persistent session. Completed jobs are reaped first via a silent
	/// `JobManager::poll()` (no job-control notifications), so the count
	/// reflects only processes still alive. Returns 0 when no session core is
	/// materialized. The host uses this to decide whether to retain a per-call
	/// shell whose background children are still running instead of dropping it
	/// (which would SIGKILL them on kill-on-drop).
	pub async fn live_background_job_count(&self) -> u32 {
		let mut guard = self.session.lock().await;
		let Some(core) = guard.as_mut() else {
			return 0;
		};
		let jobs = core.shell.jobs_mut();
		// Fail closed: a poll error leaves the job table in an unknown state, so
		// report 0 (drop the shell) rather than pin a retained session forever on
		// stale `representative_pid()` entries.
		if jobs.poll().is_err() {
			return 0;
		}
		u32::try_from(
			jobs
				.jobs
				.iter()
				.filter(|job| job.representative_pid().is_some())
				.count(),
		)
		.unwrap_or(u32::MAX)
	}
}

pub async fn execute_shell(
	options: ShellExecuteOptions,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancelToken,
) -> Result<ShellExecuteResult> {
	let minimizer = options
		.minimizer
		.as_ref()
		.map(minimizer::MinimizerConfig::from_options);
	let config = ShellConfig {
		session_env:   options.session_env,
		snapshot_path: options.snapshot_path,
		minimizer:     minimizer.clone(),
	};
	let run_config = ShellRunConfig {
		command: options.command,
		cwd: options.cwd,
		env: options.env,
		minimizer,
		cpu_budget_id: options.cpu_budget_id,
	};
	run_shell_oneshot(config, run_config, on_chunk, cancel_token).await
}

/// Optional per-stream raw byte sinks for [`execute_shell_streams`].
///
/// When a sink is `Some`, that stream's pipe is drained directly into the
/// channel with no UTF-8 decoding and no merging. When `None`, the
/// corresponding pipe is still drained (to avoid blocking the child) but
/// its bytes are dropped.
#[derive(Default)]
pub struct StreamSinks {
	pub stdout: Option<Sender<Bytes>>,
	pub stderr: Option<Sender<Bytes>>,
}

/// One-shot execution that delivers stdout/stderr as raw byte chunks.
///
/// Bytes are delivered on separate channels with no UTF-8 decoding and no
/// merging. The minimizer is intentionally disabled — its
/// `MinimizerResult.text` contract presumes a single merged transcript.
pub async fn execute_shell_streams(
	options: ShellExecuteOptions,
	streams: StreamSinks,
	cancel_token: CancelToken,
) -> Result<ShellExecuteResult> {
	let config = ShellConfig {
		session_env:   options.session_env,
		snapshot_path: options.snapshot_path,
		minimizer:     None,
	};
	let run_config = ShellRunConfig {
		command:       options.command,
		cwd:           options.cwd,
		env:           options.env,
		minimizer:     None,
		cpu_budget_id: options.cpu_budget_id,
	};
	run_shell_oneshot_streams(config, run_config, streams, cancel_token).await
}

async fn run_shell_session(
	session: Arc<TokioMutex<Option<ShellSessionCore>>>,
	abort_state: ShellAbortState,
	config: ShellConfig,
	run_config: ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	ct: &mut CancelToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	#[cfg(windows)] windows_runs: Arc<WindowsSessionRuns>,
) -> Result<ShellRunResult> {
	let tokio_cancel = CancellationToken::new();
	let spawn_budget = spawn_budget_for(&run_config);
	let process_cancel_bridge = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		let spawn_registry = spawn_registry.clone();
		#[cfg(windows)]
		let windows_runs = windows_runs.clone();
		async move {
			tokio_cancel.cancelled().await;
			#[cfg(windows)]
			let earlier_runs: Vec<_> = {
				let mut runs = windows_runs.lock();
				let earlier_count = runs
					.iter()
					.position(|run| Arc::ptr_eq(run, &spawn_registry))
					.unwrap_or(0);
				runs.drain(..earlier_count).collect()
			};
			terminate_run(&spawn_registry).await;
			#[cfg(windows)]
			for run in earlier_runs.into_iter().rev() {
				terminate_run(&run).await;
			}
		}
	});

	let mut run_task = tokio::spawn({
		let session = session.clone();
		let abort_state = abort_state.clone();
		let tokio_cancel = tokio_cancel.clone();
		let at = ct.emplace_abort_token();
		let spawn_registry = spawn_registry.clone();
		let spawn_budget = spawn_budget.clone();
		#[cfg(windows)]
		let windows_runs = windows_runs.clone();
		async move {
			let mut session_guard = session.lock().await;
			#[cfg(windows)]
			{
				let mut runs = windows_runs.lock();
				if tokio_cancel.is_cancelled() {
					return Err(Error::msg("Shell run cancelled while queued"));
				}
				// Another owner can still be about to spawn into this registry.
				runs.retain(|run| Arc::strong_count(run) > 1 || run.is_occupied());
				runs.push(spawn_registry.clone());
			}
			abort_state.set(at).await;

			let session = match &mut *session_guard {
				Some(session) => session,
				None => session_guard.insert(
					create_session_for_run(
						&config,
						Some(spawn_registry.clone()),
						Some(tokio_cancel.clone()),
						spawn_budget.clone(),
					)
					.await?,
				),
			};
			run_shell_command(
				session,
				&run_config,
				on_chunk,
				tokio_cancel,
				spawn_registry,
				spawn_budget,
			)
			.await
		}
	});

	let res = tokio::select! {
		res = &mut run_task => res,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(Duration::from_secs(2), &mut run_task).await;
			let (output_incomplete, captured_output) = match graceful {
				Ok(Ok(Ok(output))) => (output.output_incomplete, output.captured_output),
				Ok(_) => (true, None),
				Err(_) => {
					run_task.abort();
					let _ = run_task.await;
					(true, None)
				},
			};
			abort_state.clear().await;
			// Process cleanup does not need the session lock. Reset the shell only
			// if a later run has not taken it.
			if let Ok(mut guard) = session.try_lock() {
				#[cfg(windows)]
				let can_reset = windows_runs
					.lock()
					.last()
					.is_some_and(|run| Arc::ptr_eq(run, &spawn_registry));
				#[cfg(not(windows))]
				let can_reset = true;
				if can_reset {
					*guard = None;
				}
			}
			let _ = process_cancel_bridge.await;
			return Ok(ShellRunResult {
				exit_code: None,
				signal: None,
				cancelled: matches!(reason, AbortReason::Signal),
				timed_out: matches!(reason, AbortReason::Timeout),
				output_incomplete,
				captured_output,
				minimized: None,
				working_dir: None,
			});
		}
	};
	let res =
		res.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))));
	process_cancel_bridge.abort();
	let _ = process_cancel_bridge.await;
	abort_state.clear().await;

	let keepalive = res
		.as_ref()
		.is_ok_and(|output| session_keepalive(&output.result));
	if !keepalive {
		*session.lock().await = None;
	}
	let output = res?;
	Ok(ShellRunResult {
		exit_code:         Some(exit_code(&output.result)),
		signal:            output.result.signal,
		cancelled:         false,
		timed_out:         false,
		output_incomplete: output.output_incomplete,
		captured_output:   output.captured_output,
		working_dir:       output.working_dir,
		minimized:         output.minimized,
	})
}

async fn run_shell_oneshot(
	config: ShellConfig,
	run_config: ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	ct: CancelToken,
) -> Result<ShellExecuteResult> {
	let tokio_cancel = CancellationToken::new();
	let spawn_registry = Arc::new(process::SpawnRegistry::new());
	let spawn_budget = spawn_budget_for(&run_config);
	let process_cancel_bridge = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		let spawn_registry = spawn_registry.clone();
		async move {
			tokio_cancel.cancelled().await;
			terminate_run(&spawn_registry).await;
		}
	});

	let mut task = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		let spawn_registry = spawn_registry.clone();
		let spawn_budget = spawn_budget.clone();
		async move {
			let mut session = create_session_for_run(
				&config,
				Some(spawn_registry.clone()),
				Some(tokio_cancel.clone()),
				spawn_budget.clone(),
			)
			.await?;
			run_shell_command(
				&mut session,
				&run_config,
				on_chunk,
				tokio_cancel,
				spawn_registry,
				spawn_budget,
			)
			.await
		}
	});

	let run_result = tokio::select! {
		result = &mut task => result,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(Duration::from_secs(2), &mut task).await;
			let (output_incomplete, captured_output) = match graceful {
				Ok(Ok(Ok(output))) => (output.output_incomplete, output.captured_output),
				Ok(_) => (true, None),
				Err(_) => {
					task.abort();
					let _ = task.await;
					(true, None)
				},
			};
			let _ = process_cancel_bridge.await;
			return Ok(ShellExecuteResult {
				exit_code:         None,
				signal:            None,
				cancelled:         matches!(reason, AbortReason::Signal),
				timed_out:         matches!(reason, AbortReason::Timeout),
				output_incomplete,
				captured_output,
				minimized:         None,
				working_dir:       None,
			});
		},
	};

	process_cancel_bridge.abort();
	let _ = process_cancel_bridge.await;
	let output = run_result
		.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))))?;
	Ok(ShellExecuteResult {
		exit_code:         Some(exit_code(&output.result)),
		signal:            output.result.signal,
		cancelled:         false,
		timed_out:         false,
		output_incomplete: output.output_incomplete,
		captured_output:   output.captured_output,
		working_dir:       output.working_dir,
		minimized:         output.minimized,
	})
}

async fn run_shell_oneshot_streams(
	config: ShellConfig,
	run_config: ShellRunConfig,
	streams: StreamSinks,
	ct: CancelToken,
) -> Result<ShellExecuteResult> {
	let tokio_cancel = CancellationToken::new();
	let spawn_registry = Arc::new(process::SpawnRegistry::new());
	let spawn_budget = spawn_budget_for(&run_config);
	let process_cancel_bridge = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		let spawn_registry = spawn_registry.clone();
		async move {
			tokio_cancel.cancelled().await;
			terminate_run(&spawn_registry).await;
		}
	});

	let mut task = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		let spawn_registry = spawn_registry.clone();
		let spawn_budget = spawn_budget.clone();
		async move {
			let mut session = create_session_for_run(
				&config,
				Some(spawn_registry.clone()),
				Some(tokio_cancel.clone()),
				spawn_budget.clone(),
			)
			.await?;
			run_shell_command_streams(
				&mut session,
				&run_config,
				streams,
				tokio_cancel,
				spawn_registry,
				spawn_budget,
			)
			.await
		}
	});

	let run_result = tokio::select! {
		result = &mut task => result,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(Duration::from_secs(2), &mut task).await;
			if graceful.is_err() {
				task.abort();
				let _ = task.await;
			}
			let _ = process_cancel_bridge.await;
			return Ok(ShellExecuteResult {
				exit_code: None,
				signal: None,
				cancelled: matches!(reason, AbortReason::Signal),
				timed_out: matches!(reason, AbortReason::Timeout),
				output_incomplete: false,
				captured_output:   None,
				minimized: None,
				working_dir: None,
			});
		},
	};

	process_cancel_bridge.abort();
	let _ = process_cancel_bridge.await;
	let res = run_result
		.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))));
	let (exec, working_dir) = res?;
	Ok(ShellExecuteResult {
		exit_code: Some(exit_code(&exec)),
		signal: exec.signal,
		cancelled: false,
		timed_out: false,
		output_incomplete: false,
		captured_output: None,
		working_dir,
		minimized: None,
	})
}

fn null_file() -> Result<OpenFile> {
	openfiles::null().map_err(|err| Error::msg(format!("Failed to create null file: {err}")))
}

const fn exit_code(result: &ExecutionResult) -> i32 {
	match result.exit_code {
		ExecutionExitCode::Success => 0,
		ExecutionExitCode::GeneralError => 1,
		ExecutionExitCode::InvalidUsage => 2,
		ExecutionExitCode::Unimplemented => 99,
		ExecutionExitCode::CannotExecute => 126,
		ExecutionExitCode::NotFound => 127,
		ExecutionExitCode::Interrupted => 130,
		ExecutionExitCode::BrokenPipe => 141,
		ExecutionExitCode::Custom(code) => code as i32,
	}
}

#[cfg(windows)]
const fn normalize_env_key(key: &str) -> &str {
	if key.eq_ignore_ascii_case("PATH") {
		"PATH"
	} else {
		key
	}
}

#[cfg(not(windows))]
const fn normalize_env_key(key: &str) -> &str {
	key
}

/// Canonical spelling for a key inherited from the host environment (the
/// process env or the caller-forwarded session env). Windows env names are
/// case-insensitive, so a host `Temp` must still surface as `$TEMP` in the
/// case-sensitive shell. Per-command env keeps the narrower
/// [`normalize_env_key`]: a lowercase `tmp` there is an ordinary variable.
#[cfg(windows)]
const fn normalize_inherited_env_key(key: &str) -> &str {
	if key.eq_ignore_ascii_case("TEMP") {
		"TEMP"
	} else if key.eq_ignore_ascii_case("TMP") {
		"TMP"
	} else if key.eq_ignore_ascii_case("TMPDIR") {
		"TMPDIR"
	} else {
		normalize_env_key(key)
	}
}

#[cfg(not(windows))]
const fn normalize_inherited_env_key(key: &str) -> &str {
	key
}

/// Value exported for an inherited (already normalized) env key.
///
/// A host `TEMP`/`TMP`/`TMPDIR` may carry an 8.3 profile alias
/// (`C:\Users\ADMINI~1\...`) while `cd` stores the long form in `PWD`, so
/// `cd "$TEMP"` would leave the two spellings disagreeing. Absolute temp paths
/// are expanded with the same `GetLongPathNameW` routine `cd` uses (symlinks
/// and junctions kept); anything else, or a failed expansion, passes through.
#[cfg(windows)]
fn inherited_env_value<'a>(key: &str, value: &'a str) -> std::borrow::Cow<'a, str> {
	let path = std::path::Path::new(value);
	if !matches!(key, "TEMP" | "TMP" | "TMPDIR") || !path.is_absolute() {
		return std::borrow::Cow::Borrowed(value);
	}
	match brush_core::sys::fs::expand_to_long_path(path)
		.into_os_string()
		.into_string()
	{
		Ok(expanded) => std::borrow::Cow::Owned(expanded),
		Err(_) => std::borrow::Cow::Borrowed(value),
	}
}

#[cfg(not(windows))]
const fn inherited_env_value<'a>(_key: &str, value: &'a str) -> std::borrow::Cow<'a, str> {
	std::borrow::Cow::Borrowed(value)
}

/// Copies the host environment into `shell`, merging duplicate `PATH` values
/// and registering the merged `PATH` last.
#[cfg(test)]
fn copy_env_into_shell(
	shell: &mut BrushShell,
	env: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> Result<()> {
	copy_env_into_shell_with_expand(shell, env, true)
}

fn copy_env_into_shell_with_expand(
	shell: &mut BrushShell,
	env: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
	expand_temp: bool,
) -> Result<()> {
	let mut merged_path: Option<String> = None;
	for (key, value) in env {
		let (Some(key), Some(value)) = (key.to_str(), value.to_str()) else {
			continue;
		};
		let normalized_key = normalize_inherited_env_key(key);
		if should_skip_env_var(normalized_key) {
			continue;
		}
		if normalized_key == "PATH" {
			merged_path = Some(match merged_path {
				Some(existing) => merge_path_values(&existing, value),
				None => value.to_string(),
			});
			continue;
		}
		let value = if expand_temp {
			inherited_env_value(normalized_key, value)
		} else {
			std::borrow::Cow::Borrowed(value)
		};
		let mut var = ShellVariable::new(ShellValue::String(value.into_owned()));
		var.export();
		shell
			.env_mut()
			.set_global(normalized_key, var)
			.map_err(|err| Error::msg(format!("Failed to set env: {err}")))?;
	}

	#[cfg(windows)]
	if merged_path.is_none()
		&& let Some(value) = std::env::var_os("Path").or_else(|| std::env::var_os("PATH"))
	{
		merged_path = Some(value.to_string_lossy().into_owned());
	}

	if let Some(path_value) = &merged_path {
		let mut var = ShellVariable::new(ShellValue::String(path_value.clone()));
		var.export();
		shell
			.env_mut()
			.set_global("PATH", var)
			.map_err(|err| Error::msg(format!("Failed to set env: {err}")))?;
	}
	Ok(())
}
#[cfg(windows)]
fn merge_path_values(existing: &str, incoming: &str) -> String {
	let mut merged = Vec::new();
	let mut seen = HashSet::new();
	push_unique_paths(&mut merged, &mut seen, existing);
	push_unique_paths(&mut merged, &mut seen, incoming);

	std::env::join_paths(merged.iter())
		.map_or_else(|_| merged.join(";"), |paths| paths.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn push_unique_paths(merged: &mut Vec<String>, seen: &mut HashSet<String>, value: &str) {
	for segment in std::env::split_paths(value) {
		let segment_str = segment.to_string_lossy().into_owned();
		let normalized = normalize_path_segment(&segment_str);
		if normalized.is_empty() {
			continue;
		}
		if seen.insert(normalized) {
			merged.push(segment_str);
		}
	}
}

#[cfg(windows)]
fn normalize_path_segment(segment: &str) -> String {
	let trimmed = segment.trim().trim_matches('"');
	if trimmed.is_empty() {
		return String::new();
	}

	let mut normalized = std::path::PathBuf::new();
	for component in std::path::Path::new(trimmed).components() {
		normalized.push(component.as_os_str());
	}

	normalized.to_string_lossy().to_ascii_lowercase()
}

#[cfg(not(windows))]
fn merge_path_values(_existing: &str, incoming: &str) -> String {
	incoming.to_string()
}

#[cfg(test)]
async fn create_session(config: &ShellConfig) -> Result<ShellSessionCore> {
	create_session_for_run(config, None, None, None).await
}

async fn create_session_for_run(
	config: &ShellConfig,
	spawn_registry: Option<Arc<process::SpawnRegistry>>,
	cancel_token: Option<CancellationToken>,
	spawn_budget: Option<Arc<BudgetGroup>>,
) -> Result<ShellSessionCore> {
	let mut shell = BrushShell::builder()
		.do_not_inherit_env(true)
		.profile(ProfileLoadBehavior::Skip)
		.rc(RcLoadBehavior::Skip)
		.builtins(default_builtins(BuiltinSet::BashMode))
		.build()
		.await
		.map_err(|err| Error::msg(format!("Failed to initialize shell: {err}")))?;

	if let Some(exec_builtin) = shell.builtin_mut("exec") {
		exec_builtin.disabled = true;
	}
	if let Some(suspend_builtin) = shell.builtin_mut("suspend") {
		suspend_builtin.disabled = true;
	}
	shell.register_builtin("sleep", builtins::builtin::<SleepCommand, _>());
	shell.register_builtin("timeout", builtins::builtin::<TimeoutCommand, _>());
	// In-process uutils-backed builtins (vendored + patched): consistent,
	// cross-platform implementations that run without spawning a process and
	// resolve paths against the shell working directory. The whole set can be
	// disabled (falling back to system binaries) via
	// VEYYON_DISABLE_UUTILS_BUILTINS; the destructive pair additionally honors
	// VEYYON_DISABLE_UUTILS_DESTRUCTIVE.
	if !uutils_env_disabled(config, "VEYYON_DISABLE_UUTILS_BUILTINS") {
		shell.register_builtin("mkdir", crate::coreutils::mkdir_builtin());
		shell.register_builtin("head", crate::coreutils::head_builtin());
		shell.register_builtin("tail", crate::coreutils::tail_builtin());
		shell.register_builtin("wc", crate::coreutils::wc_builtin());
		shell.register_builtin("sort", crate::coreutils::sort_builtin());
		shell.register_builtin("ls", crate::coreutils::ls_builtin());
		shell.register_builtin("find", crate::coreutils::find_builtin());
		shell.register_builtin("grep", crate::coreutils::grep_builtin());
		shell.register_builtin("rg", crate::coreutils::rg_builtin());
		shell.register_builtin("fd", crate::fd::fd_builtin());
		shell.register_builtin("cat", crate::coreutils::cat_builtin());
		shell.register_builtin("uniq", crate::coreutils::uniq_builtin());
		shell.register_builtin("base64", crate::coreutils::base64_builtin());
		shell.register_builtin("md5sum", crate::coreutils::md5sum_builtin());
		shell.register_builtin("sha1sum", crate::coreutils::sha1sum_builtin());
		shell.register_builtin("sha224sum", crate::coreutils::sha224sum_builtin());
		shell.register_builtin("sha256sum", crate::coreutils::sha256sum_builtin());
		shell.register_builtin("sha384sum", crate::coreutils::sha384sum_builtin());
		shell.register_builtin("sha512sum", crate::coreutils::sha512sum_builtin());
		shell.register_builtin("b2sum", crate::coreutils::b2sum_builtin());
		shell.register_builtin("basename", crate::coreutils::basename_builtin());
		shell.register_builtin("dirname", crate::coreutils::dirname_builtin());
		shell.register_builtin("readlink", crate::coreutils::readlink_builtin());
		shell.register_builtin("realpath", crate::coreutils::realpath_builtin());
		shell.register_builtin("touch", crate::coreutils::touch_builtin());
		shell.register_builtin("stat", crate::coreutils::stat_builtin());
		shell.register_builtin("date", crate::coreutils::date_builtin());
		shell.register_builtin("mktemp", crate::coreutils::mktemp_builtin());
		shell.register_builtin("seq", crate::coreutils::seq_builtin());
		shell.register_builtin("yes", crate::coreutils::yes_builtin());
		shell.register_builtin("printenv", crate::coreutils::printenv_builtin());
		shell.register_builtin("truncate", crate::coreutils::truncate_builtin());
		shell.register_builtin("tac", crate::coreutils::tac_builtin());
		shell.register_builtin("nproc", crate::coreutils::nproc_builtin());
		shell.register_builtin("uname", crate::coreutils::uname_builtin());
		shell.register_builtin("whoami", crate::coreutils::whoami_builtin());
		shell.register_builtin("hostname", crate::coreutils::hostname_builtin());
		shell.register_builtin("which", crate::which::which_builtin());
		shell.register_builtin("diff", crate::coreutils::diff_builtin());
		shell.register_builtin("cut", crate::coreutils::cut_builtin());
		shell.register_builtin("tee", crate::coreutils::tee_builtin());
		shell.register_builtin("tr", crate::coreutils::tr_builtin());
		shell.register_builtin("paste", crate::coreutils::paste_builtin());
		shell.register_builtin("comm", crate::coreutils::comm_builtin());
		shell.register_builtin("sed", crate::coreutils::sed_builtin());
		shell.register_builtin("xargs", crate::coreutils::xargs_builtin());
		shell.register_builtin("jq", crate::coreutils::jq_builtin());
		if !uutils_env_disabled(config, "VEYYON_DISABLE_UUTILS_DESTRUCTIVE") {
			if !uutils_env_disabled(config, "VEYYON_DISABLE_RM_BUILTIN") {
				shell.register_builtin("rm", crate::coreutils::rm_builtin());
			}
			if !uutils_env_disabled(config, "VEYYON_DISABLE_MV_BUILTIN") {
				shell.register_builtin("mv", crate::coreutils::mv_builtin());
			}
			// ln can clobber existing files via -f; gate it with the destructive set.
			shell.register_builtin("ln", crate::coreutils::ln_builtin());
		}
	}

	copy_env_into_shell_with_expand(&mut shell, std::env::vars_os(), !cfg!(windows))?;

	if let Some(env) = config.session_env.as_ref() {
		for (key, value) in env {
			let normalized_key = normalize_inherited_env_key(key);
			if should_skip_env_var(normalized_key) {
				continue;
			}
			// On Windows, temp expansion runs off the Tokio runtime below
			// alongside Windows PATH setup so synchronous GetLongPathNameW
			// calls never stall Tokio workers.
			#[cfg(windows)]
			let value = std::borrow::Cow::Borrowed(value.as_str());
			#[cfg(not(windows))]
			let value = inherited_env_value(normalized_key, value);
			let mut var = ShellVariable::new(ShellValue::String(value.into_owned()));
			var.export();
			shell
				.env_mut()
				.set_global(normalized_key, var)
				.map_err(|err| Error::msg(format!("Failed to set env: {err}")))?;
		}
	}
	apply_env_fallback(&mut shell)?;
	// The nohup builtin detaches its operand into a new session (see
	// NohupCommand) so a backgrounded server survives this embedded shell's
	// kill-on-drop teardown. It therefore shadows any system `nohup` (which does
	// NOT escape the process-group kill) — unless explicitly opted out via
	// VEYYON_DISABLE_NOHUP_BUILTIN (session env or process env), in which case bare
	// `nohup` resolves to the real coreutils binary.
	let nohup_builtin_disabled = {
		let raw = config
			.session_env
			.as_ref()
			.and_then(|env| env.get("VEYYON_DISABLE_NOHUP_BUILTIN").cloned())
			.or_else(|| std::env::var("VEYYON_DISABLE_NOHUP_BUILTIN").ok());
		matches!(raw.as_deref(), Some(v) if !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
	};
	let should_register_nohup = !nohup_builtin_disabled;
	if should_register_nohup {
		shell.register_builtin(
			"nohup",
			builtins::builtin::<NohupCommand, _>().transparent_background_wrapper(),
		);
	}

	#[cfg(windows)]
	configure_windows_session_cancellable(&mut shell, cancel_token.as_ref()).await?;

	if let Some(snapshot_path) = config.snapshot_path.as_ref() {
		source_snapshot(&mut shell, snapshot_path, spawn_registry, cancel_token, spawn_budget)
			.await?;
	}

	Ok(ShellSessionCore {
		shell,
		#[cfg(all(test, windows))]
		drain_pauses: Default::default(),
	})
}

async fn source_snapshot(
	shell: &mut BrushShell,
	snapshot_path: &str,
	spawn_registry: Option<Arc<process::SpawnRegistry>>,
	cancel_token: Option<CancellationToken>,
	spawn_budget: Option<Arc<BudgetGroup>>,
) -> Result<()> {
	let mut params = shell.default_exec_params();
	let source_info = SourceInfo::from("veyyon-natives:snapshot");
	params.set_fd(OpenFiles::STDIN_FD, null_file()?);
	params.set_fd(OpenFiles::STDOUT_FD, null_file()?);
	params.set_fd(OpenFiles::STDERR_FD, null_file()?);
	if let Some(cancel_token) = cancel_token {
		params.set_cancel_token(cancel_token);
	}
	if let Some(spawn_registry) = spawn_registry {
		params.set_spawn_observer(spawn_observer(spawn_registry, spawn_budget));
	}

	let escaped = snapshot_path.replace('\'', "'\\''");
	let command = format!("source '{escaped}'");
	shell
		.run_string(command, &source_info, &params)
		.await
		.map_err(|err| Error::msg(format!("Failed to source snapshot: {err}")))?;
	Ok(())
}

#[derive(Clone, Copy)]
enum CommandCaptureMode {
	Streaming,
	Buffered { max_capture_bytes: usize },
}

/// What one command run hands the session and oneshot paths: the execution
/// result plus the capture metadata. A stalled capture keeps its status and
/// reports its raw prefix.
struct ShellCommandOutput {
	result:            ExecutionResult,
	minimized:         Option<MinimizerResult>,
	working_dir:       Option<String>,
	output_incomplete: bool,
	captured_output:   Option<String>,
}

struct CommandRunOutput {
	result:   ExecutionResult,
	buffered: Option<BufferedOutput>,
}

struct ChainCapture {
	original_text: String,
	text:          String,
	input_bytes:   usize,
	changed:       bool,
}

impl ChainCapture {
	const fn new() -> Self {
		Self {
			original_text: String::new(),
			text:          String::new(),
			input_bytes:   0,
			changed:       false,
		}
	}

	fn push(&mut self, original: &str, original_input_bytes: usize, minimized: &str, changed: bool) {
		self.original_text.push_str(original);
		self.text.push_str(minimized);
		self.input_bytes = self.input_bytes.saturating_add(original_input_bytes);
		self.changed |= changed;
	}
}

async fn run_shell_command(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	spawn_budget: Option<Arc<BudgetGroup>>,
) -> Result<ShellCommandOutput> {
	if let Some(cwd) = options.cwd.as_deref() {
		set_shell_working_dir_if_changed(&mut session.shell, cwd)?;
	}

	let env_scope_pushed = apply_command_env(&mut session.shell, options.env.as_ref())?;

	let minimizer_mode = if let Some(config) = options.minimizer.as_ref() {
		minimizer::engine::mode_for(&options.command, config)
	} else {
		minimizer::engine::MinimizerMode::None
	};

	let result = match minimizer_mode {
		minimizer::engine::MinimizerMode::SegmentedChain => {
			run_shell_command_segmented_chain(
				session,
				options,
				on_chunk,
				cancel_token,
				spawn_registry,
				spawn_budget,
			)
			.await
		},
		minimizer::engine::MinimizerMode::WholeCommand | minimizer::engine::MinimizerMode::None => {
			run_shell_command_single(
				session,
				options,
				on_chunk,
				cancel_token,
				spawn_registry,
				spawn_budget,
				minimizer_mode,
			)
			.await
		},
	};

	if env_scope_pushed {
		session
			.shell
			.env_mut()
			.pop_scope(EnvironmentScope::Command)
			.map_err(|err| Error::msg(format!("Failed to pop env scope: {err}")))?;
	}

	result.map(|output| ShellCommandOutput {
		working_dir: Some(session.shell.working_dir().to_string_lossy().into_owned()),
		..output
	})
}

async fn run_shell_command_single(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	spawn_budget: Option<Arc<BudgetGroup>>,
	minimizer_mode: minimizer::engine::MinimizerMode,
) -> Result<ShellCommandOutput> {
	debug_assert!(!matches!(minimizer_mode, minimizer::engine::MinimizerMode::SegmentedChain));

	let params = session.shell.default_exec_params();
	let capture_mode = match minimizer_mode {
		minimizer::engine::MinimizerMode::WholeCommand => {
			let Some(config) = options.minimizer.as_ref() else {
				return Err(Error::msg("Missing minimizer config for whole-command mode"));
			};
			CommandCaptureMode::Buffered { max_capture_bytes: config.max_capture_bytes as usize }
		},
		minimizer::engine::MinimizerMode::None => CommandCaptureMode::Streaming,
		minimizer::engine::MinimizerMode::SegmentedChain => CommandCaptureMode::Streaming,
	};
	let capture_limit = match capture_mode {
		CommandCaptureMode::Buffered { max_capture_bytes } => max_capture_bytes,
		CommandCaptureMode::Streaming => usize::MAX,
	};

	let command_run = run_shell_command_once(
		session,
		options.command.clone(),
		params,
		on_chunk,
		cancel_token,
		spawn_registry,
		spawn_budget,
		capture_mode,
	)
	.await?;
	let output_incomplete = command_run
		.buffered
		.as_ref()
		.is_some_and(|buffered| buffered.incomplete);
	let mut minimized_out = None;
	let mut captured_output = None;
	if let Some(buffered) = command_run.buffered {
		if buffered.incomplete {
			// Minimizing needs the whole transcript, so an incomplete capture keeps only
			// its raw prefix.
			captured_output = Some(bounded_prefix(buffered.text, capture_limit));
		} else if let Some(config) = options.minimizer.as_ref()
			&& !buffered.exceeded
		{
			// When the capture cap is exceeded the output was streamed raw and never
			// buffered, so nothing was minimized: `minimized` stays absent, matching
			// every other passthrough path and `apply_shell_minimizer`.
			let minimized = match minimizer_mode {
				minimizer::engine::MinimizerMode::WholeCommand => minimizer::apply(
					&options.command,
					&buffered.text,
					exit_code(&command_run.result),
					config,
				),
				minimizer::engine::MinimizerMode::None => {
					minimizer::MinimizerOutput::passthrough(&buffered.text)
				},
				minimizer::engine::MinimizerMode::SegmentedChain => {
					minimizer::MinimizerOutput::passthrough(&buffered.text)
				},
			};
			// Surface telemetry only when the filter actually rewrote the output and kept
			// the original buffer. A supported filter that leaves the output unchanged
			// reports `changed: false` with no `original_text` and must NOT set
			// `minimized`.
			if minimized.changed
				&& let Some(original_text) = minimized.original_text
			{
				let output_bytes = u32::try_from(minimized.text.len()).unwrap_or(u32::MAX);
				minimized_out = Some(MinimizerResult {
					filter: minimized.filter.to_string(),
					text: minimized.text,
					original_text,
					input_bytes: u32::try_from(minimized.input_bytes).unwrap_or(u32::MAX),
					output_bytes,
				});
			}
		}
	}

	Ok(ShellCommandOutput {
		result: command_run.result,
		minimized: minimized_out,
		working_dir: None,
		output_incomplete,
		captured_output,
	})
}

async fn run_shell_command_segmented_chain(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	spawn_budget: Option<Arc<BudgetGroup>>,
) -> Result<ShellCommandOutput> {
	let Some(config) = options.minimizer.as_ref() else {
		return run_shell_command_single(
			session,
			options,
			on_chunk,
			cancel_token,
			spawn_registry,
			spawn_budget,
			minimizer::engine::MinimizerMode::None,
		)
		.await;
	};

	// When minimizer is disabled, don't segment — stream the original single path.
	if !config.enabled {
		return run_shell_command_single(
			session,
			options,
			on_chunk,
			cancel_token,
			spawn_registry,
			spawn_budget,
			minimizer::engine::MinimizerMode::None,
		)
		.await;
	}

	let minimizer::plan::CommandPlan::Chain { segments } =
		minimizer::plan::analyze(&options.command)
	else {
		return run_shell_command_single(
			session,
			options,
			on_chunk,
			cancel_token,
			spawn_registry,
			spawn_budget,
			minimizer::engine::MinimizerMode::None,
		)
		.await;
	};

	let params = session.shell.default_exec_params();
	let mut aggregate = Some(ChainCapture::new());
	let mut previous_succeeded = true;
	let mut last_result = None;
	let mut output_incomplete = false;
	let mut captured_output: Option<String> = None;
	let max_capture_bytes = config.max_capture_bytes as usize;
	for segment in segments {
		if segment.run_if_previous_succeeded && !previous_succeeded {
			continue;
		}

		let mut segment_params = params.clone();
		segment_params.suppress_errexit = segment.suppress_errexit;
		let capture_mode = if aggregate.is_some() || output_incomplete {
			CommandCaptureMode::Buffered { max_capture_bytes }
		} else {
			CommandCaptureMode::Streaming
		};

		let command_run = run_shell_command_once(
			session,
			segment.command.clone(),
			segment_params,
			on_chunk.clone(),
			cancel_token.clone(),
			spawn_registry.clone(),
			spawn_budget.clone(),
			capture_mode,
		)
		.await?;

		let exit = exit_code(&command_run.result);
		previous_succeeded = exit == 0;

		if let Some(buffered) = command_run.buffered {
			if output_incomplete {
				if let Some(prefix) = captured_output.as_mut() {
					prefix.push_str(&buffered.text);
					*prefix = bounded_prefix(std::mem::take(prefix), max_capture_bytes);
				}
			} else if buffered.incomplete {
				// Keep execution order and exit status. Only minimization stops when a
				// segment's output is incomplete.
				let mut prefix = aggregate
					.take()
					.map_or_else(String::new, |capture| capture.original_text);
				prefix.push_str(&buffered.text);
				captured_output = Some(bounded_prefix(prefix, max_capture_bytes));
				output_incomplete = true;
			} else if buffered.exceeded {
				// Cap exceeded: the output was streamed raw, so drop the buffered aggregate
				// so the remaining segments stream too. No minimization happened, so we
				// emit no `minimized` telemetry (see below).
				aggregate = None;
			} else if let Some(capture) = aggregate.as_mut() {
				let next_input_bytes = capture.input_bytes.saturating_add(buffered.input_bytes);
				if next_input_bytes > max_capture_bytes {
					aggregate = None;
				} else {
					let minimized = minimizer::apply(&segment.command, &buffered.text, exit, config);
					capture.push(
						&buffered.text,
						buffered.input_bytes,
						&minimized.text,
						minimized.changed,
					);
				}
			}
		} else if aggregate.is_some() {
			aggregate = None;
		}

		let keep_running = session_keepalive(&command_run.result) && !cancel_token.is_cancelled();
		last_result = Some(command_run.result);
		if !keep_running {
			break;
		}
	}

	let Some(result) = last_result else {
		return Err(Error::msg("Segmented chain executed no segments"));
	};

	let minimized_out = aggregate
		// Only surface telemetry when the segmented chain actually rewrote the
		// output; a `chain-noop` capture (`changed == false`) must yield `None`,
		// matching the public `ShellRunResult.minimized` contract.
		.filter(|capture| capture.changed)
		.map(|capture| {
			let minimized = minimizer::chain_output(
				capture.text,
				capture.original_text,
				capture.input_bytes,
				capture.changed,
			);
			MinimizerResult {
				filter:        minimized.filter.to_string(),
				text:          minimized.text,
				original_text: minimized.original_text.unwrap_or_default(),
				input_bytes:   u32::try_from(minimized.input_bytes).unwrap_or(u32::MAX),
				output_bytes:  u32::try_from(minimized.output_bytes).unwrap_or(u32::MAX),
			}
		});
	// A chain that overflowed the aggregate cap streamed its output raw and was
	// not minimized — `minimized_out` stays `None`, matching the whole-command
	// path and `apply_shell_minimizer`. (Previously a `too-large` result with
	// empty `text` was emitted, a footgun for consumers keying off presence.)

	Ok(ShellCommandOutput {
		result,
		minimized: minimized_out,
		working_dir: None,
		output_incomplete,
		captured_output,
	})
}

async fn run_shell_command_once(
	session: &mut ShellSessionCore,
	mut command: String,
	mut params: ExecutionParameters,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	spawn_budget: Option<Arc<BudgetGroup>>,
	capture_mode: CommandCaptureMode,
) -> Result<CommandRunOutput> {
	let (reader_file, writer_file) = pipe_to_files("output")?;

	let stdout_file = OpenFile::from(
		writer_file
			.try_clone()
			.map_err(|err| Error::msg(format!("Failed to clone pipe: {err}")))?,
	);
	let stderr_file = OpenFile::from(writer_file);

	params.set_fd(OpenFiles::STDIN_FD, null_file()?);
	params.set_fd(OpenFiles::STDOUT_FD, stdout_file);
	params.set_fd(OpenFiles::STDERR_FD, stderr_file);
	params.process_group_policy = ProcessGroupPolicy::NewProcessGroup;
	params.set_cancel_token(cancel_token.clone());
	params.set_spawn_observer(spawn_observer(spawn_registry.clone(), spawn_budget));
	let reader_cancel = CancellationToken::new();
	let (activity_tx, activity_rx) = flume::bounded::<()>(1);
	let reader_callback = on_chunk;
	let partial_capture = Arc::new(std::sync::Mutex::new(None));
	let mut reader_handle = tokio::spawn({
		let reader_cancel = reader_cancel.clone();
		let partial_capture = partial_capture.clone();
		async move {
			match capture_mode {
				CommandCaptureMode::Buffered { max_capture_bytes } => {
					let output = read_output_buffered_with_capture(
						reader_file,
						reader_callback,
						reader_cancel,
						activity_tx,
						max_capture_bytes,
						Some(partial_capture),
					)
					.await;
					Result::<OutputRead>::Ok(OutputRead::Buffered(output))
				},
				CommandCaptureMode::Streaming => {
					Box::pin(read_output(reader_file, reader_callback, reader_cancel, activity_tx))
						.await;
					Result::<OutputRead>::Ok(OutputRead::Streaming)
				},
			}
		}
	});
	let cancel_bridge = tokio::spawn({
		let cancel_token = cancel_token.clone();
		let reader_cancel = reader_cancel.clone();
		async move {
			cancel_token.cancelled().await;
			reader_cancel.cancel();
		}
	});
	let _reader_abort_guard = ReaderAbortGuard {
		reader_cancel: reader_cancel.clone(),
		handles:       vec![reader_handle.abort_handle(), cancel_bridge.abort_handle()],
	};
	ensure_trailing_newline_for_heredoc(&mut command);
	let source_info = SourceInfo::from("veyyon-natives:command");
	let result = session
		.shell
		.run_string(command, &source_info, &params)
		.await;

	if cancel_token.is_cancelled() {
		terminate_background_jobs(&mut session.shell);
	}

	drop(params);

	// The foreground command can complete while background jobs keep the
	// stdout/stderr pipe open. Don't hang forever waiting for EOF; drain output
	// for a short period, then cancel.
	const POST_EXIT_IDLE: Duration = Duration::from_millis(250);
	const POST_EXIT_MAX: Duration = Duration::from_secs(2);
	const READER_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(250);
	const READER_ABORT_JOIN_TIMEOUT: Duration = Duration::from_secs(1);

	#[cfg(all(test, windows))]
	if let Some((entered, resume)) = session.drain_pauses.pop_front() {
		let _ = entered.send(());
		let _ = resume.await;
	}

	let mut reader_finished = false;
	let mut reader_output = None;
	let mut idle_timer = Box::pin(time::sleep(POST_EXIT_IDLE));
	let mut max_timer = Box::pin(time::sleep(POST_EXIT_MAX));

	loop {
		tokio::select! {
			res = &mut reader_handle => {
				if let Ok(Ok(output)) = res {
					reader_output = Some(output);
				}
				reader_finished = true;
				break;
			}
			msg = activity_rx.recv_async() => {
				if msg.is_err() {
					break;
				}
				idle_timer.as_mut().reset(time::Instant::now() + POST_EXIT_IDLE);
			}
			() = &mut idle_timer => break,
			() = &mut max_timer => break,
		}
	}

	if !reader_finished {
		reader_cancel.cancel();
		match time::timeout(READER_SHUTDOWN_TIMEOUT, &mut reader_handle).await {
			Ok(Ok(Ok(output))) => reader_output = Some(output),
			Ok(_) => {},
			Err(_) => {
				reader_handle.abort();
				// Abort cannot interrupt a reader blocked in a synchronous read, so bound
				// the join. A reader that never finishes yields no capture.
				let _ = time::timeout(READER_ABORT_JOIN_TIMEOUT, &mut reader_handle).await;
			},
		}
	}
	if reader_output.is_none() {
		reader_output = take_partial_capture(&partial_capture).map(OutputRead::Buffered);
	}
	cancel_bridge.abort();
	let _ = cancel_bridge.await;

	let result = result.map_err(|err| Error::msg(format!("Shell execution failed: {err}")))?;
	let buffered = match reader_output {
		Some(OutputRead::Buffered(output)) => Some(output),
		Some(OutputRead::Streaming) | None => None,
	};
	Ok(CommandRunOutput { result, buffered })
}

async fn run_shell_command_streams(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	streams: StreamSinks,
	cancel_token: CancellationToken,
	spawn_registry: Arc<process::SpawnRegistry>,
	spawn_budget: Option<Arc<BudgetGroup>>,
) -> Result<(ExecutionResult, Option<String>)> {
	if let Some(cwd) = options.cwd.as_deref() {
		set_shell_working_dir_if_changed(&mut session.shell, cwd)?;
	}

	let env_scope_pushed = apply_command_env(&mut session.shell, options.env.as_ref())?;

	let (stdout_reader, stdout_writer) = pipe_to_files("stdout")?;
	let (stderr_reader, stderr_writer) = pipe_to_files("stderr")?;

	let stdout_file = OpenFile::from(stdout_writer);
	let stderr_file = OpenFile::from(stderr_writer);

	let mut params = session.shell.default_exec_params();
	params.set_fd(OpenFiles::STDIN_FD, null_file()?);
	params.set_fd(OpenFiles::STDOUT_FD, stdout_file);
	params.set_fd(OpenFiles::STDERR_FD, stderr_file);
	params.process_group_policy = ProcessGroupPolicy::NewProcessGroup;
	params.set_cancel_token(cancel_token.clone());
	params.set_spawn_observer(spawn_observer(spawn_registry.clone(), spawn_budget));
	let reader_cancel = CancellationToken::new();
	let (activity_tx, activity_rx) = flume::bounded::<()>(1);

	let StreamSinks { stdout: stdout_sink, stderr: stderr_sink } = streams;
	let mut stdout_handle = tokio::spawn(Box::pin(read_output_bytes(
		stdout_reader,
		stdout_sink,
		reader_cancel.clone(),
		activity_tx.clone(),
	)));
	let mut stderr_handle = tokio::spawn(Box::pin(read_output_bytes(
		stderr_reader,
		stderr_sink,
		reader_cancel.clone(),
		activity_tx,
	)));

	let cancel_bridge = tokio::spawn({
		let cancel_token = cancel_token.clone();
		let reader_cancel = reader_cancel.clone();
		async move {
			cancel_token.cancelled().await;
			reader_cancel.cancel();
		}
	});
	let _reader_abort_guard = ReaderAbortGuard {
		reader_cancel: reader_cancel.clone(),
		handles:       vec![
			stdout_handle.abort_handle(),
			stderr_handle.abort_handle(),
			cancel_bridge.abort_handle(),
		],
	};
	let mut command = options.command.clone();
	ensure_trailing_newline_for_heredoc(&mut command);
	let source_info = SourceInfo::from("veyyon-shell:streams");
	let result = session
		.shell
		.run_string(command, &source_info, &params)
		.await;

	if cancel_token.is_cancelled() {
		terminate_background_jobs(&mut session.shell);
	}

	if env_scope_pushed {
		session
			.shell
			.env_mut()
			.pop_scope(EnvironmentScope::Command)
			.map_err(|err| Error::msg(format!("Failed to pop env scope: {err}")))?;
	}

	drop(params);

	const POST_EXIT_IDLE: Duration = Duration::from_millis(250);
	const POST_EXIT_MAX: Duration = Duration::from_secs(2);
	const READER_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(250);

	let mut stdout_finished = false;
	let mut stderr_finished = false;
	let mut idle_timer = Box::pin(time::sleep(POST_EXIT_IDLE));
	let mut max_timer = Box::pin(time::sleep(POST_EXIT_MAX));

	loop {
		if stdout_finished && stderr_finished {
			break;
		}
		tokio::select! {
			res = &mut stdout_handle, if !stdout_finished => {
				let _ = res;
				stdout_finished = true;
			}
			res = &mut stderr_handle, if !stderr_finished => {
				let _ = res;
				stderr_finished = true;
			}
			msg = activity_rx.recv_async() => {
				if msg.is_err() {
					break;
				}
				idle_timer.as_mut().reset(time::Instant::now() + POST_EXIT_IDLE);
			}
			() = &mut idle_timer => break,
			() = &mut max_timer => break,
		}
	}

	if !stdout_finished || !stderr_finished {
		reader_cancel.cancel();
	}
	if !stdout_finished
		&& time::timeout(READER_SHUTDOWN_TIMEOUT, &mut stdout_handle)
			.await
			.is_err()
	{
		stdout_handle.abort();
		let _ = stdout_handle.await;
	}
	if !stderr_finished
		&& time::timeout(READER_SHUTDOWN_TIMEOUT, &mut stderr_handle)
			.await
			.is_err()
	{
		stderr_handle.abort();
		let _ = stderr_handle.await;
	}
	cancel_bridge.abort();
	let _ = cancel_bridge.await;

	let result = result.map_err(|err| Error::msg(format!("Shell execution failed: {err}")))?;
	let working_dir = Some(session.shell.working_dir().to_string_lossy().into_owned());
	Ok((result, working_dir))
}

struct ReaderAbortGuard {
	reader_cancel: CancellationToken,
	handles:       Vec<tokio::task::AbortHandle>,
}

impl Drop for ReaderAbortGuard {
	fn drop(&mut self) {
		self.reader_cancel.cancel();
		for handle in &self.handles {
			handle.abort();
		}
	}
}

#[cfg(windows)]
pub(crate) enum PipeReadiness {
	Ready(usize),
	Empty,
	Eof,
	NotAPipe,
}

#[cfg(windows)]
pub(crate) fn check_pipe_readiness(handle: std::os::windows::io::RawHandle) -> PipeReadiness {
	use windows_sys::Win32::{
		Foundation::{ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED, GetLastError},
		System::Pipes::PeekNamedPipe,
	};

	let mut bytes_available = 0u32;
	// SAFETY: handle is an open OS handle and lpTotalBytesAvail points to a local
	// u32.
	let res = unsafe {
		PeekNamedPipe(
			handle as _,
			std::ptr::null_mut(),
			0,
			std::ptr::null_mut(),
			&mut bytes_available,
			std::ptr::null_mut(),
		)
	};

	if res != 0 {
		if bytes_available > 0 {
			PipeReadiness::Ready(bytes_available as usize)
		} else {
			PipeReadiness::Empty
		}
	} else {
		// SAFETY: GetLastError queries the thread-local last Win32 error code.
		let err = unsafe { GetLastError() };
		if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED || err == ERROR_NO_DATA {
			PipeReadiness::Eof
		} else {
			PipeReadiness::NotAPipe
		}
	}
}

#[cfg(windows)]
async fn read_pipe_chunk_windows(
	reader: &mut fs::File,
	buf: &mut [u8],
	cancel_token: &CancellationToken,
	poll_count: &mut u32,
) -> io::Result<Option<usize>> {
	use std::{io::Read as _, os::windows::io::AsRawHandle};
	loop {
		if cancel_token.is_cancelled() {
			return Ok(None);
		}
		match check_pipe_readiness(reader.as_raw_handle()) {
			PipeReadiness::Ready(avail) => {
				// A ready pipe must not monopolize a single-worker runtime.
				tokio::task::yield_now().await;
				if cancel_token.is_cancelled() {
					return Ok(None);
				}
				let to_read = avail.min(buf.len());
				match reader.read(&mut buf[..to_read]) {
					Ok(0) => return Ok(None),
					Ok(n) => {
						*poll_count = 0;
						return Ok(Some(n));
					},
					Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
					Err(e) if e.raw_os_error() == Some(109) => return Ok(None),
					Err(e) => return Err(e),
				}
			},
			PipeReadiness::Empty => {
				if *poll_count == 0 {
					tokio::select! {
						() = cancel_token.cancelled() => return Ok(None),
						() = tokio::task::yield_now() => {}
					}
				} else {
					let delay = match *poll_count {
						1..=5 => Duration::from_millis(1),
						6..=20 => Duration::from_millis(2),
						_ => Duration::from_millis(5),
					};
					tokio::select! {
						() = cancel_token.cancelled() => return Ok(None),
						() = time::sleep(delay) => {}
					}
				}
				*poll_count = poll_count.saturating_add(1);
			},
			PipeReadiness::Eof => return Ok(None),
			PipeReadiness::NotAPipe => {
				if reader.metadata().is_ok_and(|meta| meta.is_file()) {
					match reader.read(buf) {
						Ok(0) => return Ok(None),
						Ok(n) => return Ok(Some(n)),
						Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
						Err(e) => return Err(e),
					}
				} else {
					static NONPIPE_READ_SEMAPHORE: std::sync::LazyLock<Arc<tokio::sync::Semaphore>> =
						std::sync::LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(32)));
					#[cfg(windows)]
					unsafe extern "system" {
						fn CancelSynchronousIo(h_thread: *mut std::ffi::c_void) -> i32;
					}
					let permit = tokio::select! {
						biased;
						() = cancel_token.cancelled() => return Ok(None),
						res = Arc::clone(&NONPIPE_READ_SEMAPHORE).acquire_owned() => {
							res.map_err(io::Error::other)?
						},
					};
					let Ok(mut cloned) = reader.try_clone() else {
						return Ok(None);
					};
					let read_len = buf.len();
					use std::sync::atomic::{AtomicBool, Ordering};
					let worker_cancelled = Arc::new(AtomicBool::new(false));
					let worker_cancelled_thread = Arc::clone(&worker_cancelled);
					let (tx, rx) = tokio::sync::oneshot::channel();
					let join_handle = std::thread::Builder::new()
						.name("veyyon-win-nonpipe-read".into())
						.spawn(move || {
							let _permit = permit;
							let mut chunk = vec![0u8; read_len];
							let res = loop {
								if worker_cancelled_thread.load(Ordering::Acquire) {
									break Ok(Vec::new());
								}
								match cloned.read(&mut chunk) {
									Ok(n) => {
										chunk.truncate(n);
										break Ok(chunk);
									},
									Err(e) if worker_cancelled_thread.load(Ordering::Acquire) => {
										let _ = e;
										break Ok(Vec::new());
									},
									Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
									Err(e) => break Err(e),
								}
							};
							let _ = tx.send(res);
						})
						.map_err(io::Error::other)?;
					struct CancelOnDrop {
						handle: Option<std::thread::JoinHandle<()>>,
						cancel: Arc<AtomicBool>,
					}
					impl Drop for CancelOnDrop {
						fn drop(&mut self) {
							self.cancel.store(true, Ordering::Release);
							if let Some(handle) = self.handle.take() {
								use std::os::windows::io::AsRawHandle;
								// SAFETY: `handle` is a live thread handle until dropped.
								unsafe {
									CancelSynchronousIo(handle.as_raw_handle());
								}
							}
						}
					}
					let mut cancel_guard =
						CancelOnDrop { handle: Some(join_handle), cancel: worker_cancelled };
					let chunk = tokio::select! {
						biased;
						() = cancel_token.cancelled() => {
							drop(cancel_guard);
							return Ok(None);
						},
						res = rx => {
							cancel_guard.handle = None;
							res.map_err(io::Error::other)??
						},
					};
					if chunk.is_empty() {
						return Ok(None);
					}
					let n = chunk.len();
					buf[..n].copy_from_slice(&chunk);
					return Ok(Some(n));
				}
			},
		}
	}
}

#[cfg(windows)]
async fn read_output_pipe_chunk_windows(
	reader: &mut fs::File,
	buf: &mut [u8],
	cancel_token: &CancellationToken,
	poll_count: &mut u32,
	drain_remaining: &mut Option<usize>,
) -> io::Result<Option<usize>> {
	use std::{
		io::{Read as _, Seek as _},
		os::windows::io::AsRawHandle,
	};

	let chunk = read_pipe_chunk_windows(reader, buf, cancel_token, poll_count).await?;
	if chunk.is_some() || !cancel_token.is_cancelled() {
		return Ok(chunk);
	}
	if *drain_remaining == Some(0) {
		return Ok(None);
	}

	// The post-exit deadline may fire before a queued reader runs. Snapshot the
	// pending bytes so later background writes cannot extend the cancellation.
	loop {
		match check_pipe_readiness(reader.as_raw_handle()) {
			PipeReadiness::Ready(available) => {
				let remaining = drain_remaining.get_or_insert(available);
				let to_read = available.min(buf.len()).min(*remaining);
				match reader.read(&mut buf[..to_read]) {
					Ok(n) => {
						*remaining -= n;
						return Ok((n != 0).then_some(n));
					},
					Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
					Err(error) => return Err(error),
				}
			},
			PipeReadiness::Empty | PipeReadiness::Eof => return Ok(None),
			PipeReadiness::NotAPipe => {
				// Only a regular file has a read that cannot block past abort. Any other
				// handle yields no bytes here, as before this change. The first drain
				// snapshots the bytes left from the current position to the file length,
				// so a file still being written cannot extend the drain.
				let Ok(meta) = reader.metadata() else {
					return Ok(None);
				};
				if !meta.is_file() {
					return Ok(None);
				}
				let remaining = match *drain_remaining {
					Some(remaining) => remaining,
					None => {
						let position = reader.stream_position()?;
						let snapshot =
							usize::try_from(meta.len().saturating_sub(position)).unwrap_or(usize::MAX);
						*drain_remaining = Some(snapshot);
						snapshot
					},
				};
				let to_read = buf.len().min(remaining);
				match reader.read(&mut buf[..to_read]) {
					Ok(0) => return Ok(None),
					Ok(n) => {
						*drain_remaining = Some(remaining - n);
						return Ok(Some(n));
					},
					Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
					Err(error) => return Err(error),
				}
			},
		}
	}
}

async fn read_output_bytes(
	reader: fs::File,
	sink: Option<Sender<Bytes>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
) {
	const BUF: usize = 65536;

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return;
	};
	#[cfg(windows)]
	let mut reader = reader;
	#[cfg(windows)]
	let mut poll_count = 0u32;
	#[cfg(windows)]
	let mut drain_remaining = None;
	#[cfg(not(any(unix, windows)))]
	let mut reader = tokio::fs::File::from_std(reader);

	loop {
		let mut buf = vec![0u8; BUF];
		#[cfg(unix)]
		let n = {
			let Ok(mut readiness) = (tokio::select! {
				ready = reader.readable() => ready,
				() = cancel_token.cancelled() => break,
			}) else {
				break;
			};
			match readiness.try_io(|inner| read_nonblocking(inner.get_ref(), &mut buf)) {
				Ok(Ok(0)) => break,
				Ok(Ok(n)) => n,
				Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
				Ok(Err(_)) => break,
				Err(_would_block) => continue,
			}
		};
		#[cfg(windows)]
		let Ok(Some(n)) = read_output_pipe_chunk_windows(
			&mut reader,
			&mut buf,
			&cancel_token,
			&mut poll_count,
			&mut drain_remaining,
		)
		.await
		else {
			break;
		};
		#[cfg(not(any(unix, windows)))]
		let n = {
			let read_future = reader.read(&mut buf);
			tokio::pin!(read_future);
			match tokio::select! {
				res = &mut read_future => res,
				() = cancel_token.cancelled() => break,
			} {
				Ok(0) => break,
				Ok(n) => n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(_) => break,
			}
		};
		let _ = activity.try_send(());
		buf.truncate(n);
		if let Some(sink) = sink.as_ref() {
			tokio::select! {
				biased;
				() = cancel_token.cancelled() => break,
				res = sink.send_async(Bytes::from(buf)) => {
					if res.is_err() {
						// Receiver dropped — stop forwarding and let the pipe close.
						break;
					}
				},
			}
		}
	}
}

impl SpawnObserver for process::SpawnRegistry {
	fn before_spawn(&self) {
		// The host's own descriptors (its session file, its log) are not all
		// opened close-on-exec; mark them so the child inherits only the
		// descriptors the command maps into it.
		veyyon_uutils_ctx::mark_host_descriptors_cloexec();
	}

	#[cfg(windows)]
	fn spawn_windows(
		&self,
		command: tokio::process::Command,
		background: bool,
	) -> io::Result<tokio::process::Child> {
		spawn_owned_windows(self, None, command, background)
	}

	fn on_spawn(&self, pid: i32, pgid: Option<i32>, background: bool) {
		cpu_budget::lower_spawn_priority(pid);
		#[cfg(windows)]
		let _ = (pgid, background); // Already pinned on the blocking pool, before resume.
		#[cfg(not(windows))]
		self.record(pgid, process::Process::from_pid(pid), background);
	}
}

/// Fan-out [`SpawnObserver`] for one run: every external child is recorded in
/// the per-run registry (teardown scoping) AND adopted into the session CPU
/// budget group when the session carries one. brush takes a single observer
/// per `ExecutionParameters`, so the two concerns compose here rather than
/// competing for the slot. The budget sits first so a child starts paying
/// into it even when the registry pin below were to fail.
struct RunSpawnObserver {
	registry: Arc<process::SpawnRegistry>,
	budget:   Option<Arc<BudgetGroup>>,
}

impl SpawnObserver for RunSpawnObserver {
	fn before_spawn(&self) {
		SpawnObserver::before_spawn(&*self.registry);
	}

	#[cfg(windows)]
	fn spawn_windows(
		&self,
		command: tokio::process::Command,
		background: bool,
	) -> io::Result<tokio::process::Child> {
		spawn_owned_windows(&self.registry, self.budget.as_deref(), command, background)
	}

	fn on_spawn(&self, pid: i32, pgid: Option<i32>, background: bool) {
		#[cfg(not(windows))]
		if let Some(budget) = &self.budget {
			budget.adopt(pid);
		}
		SpawnObserver::on_spawn(&*self.registry, pid, pgid, background);
	}
}

#[cfg(windows)]
fn spawn_owned_windows(
	registry: &process::SpawnRegistry,
	budget: Option<&BudgetGroup>,
	command: tokio::process::Command,
	background: bool,
) -> io::Result<tokio::process::Child> {
	registry.windows_job.spawn(command, |pid| {
		if let Ok(pid) = i32::try_from(pid) {
			if let Some(budget) = budget {
				budget.adopt(pid);
			}
			// The Child keeps this PID pinned while we open our own handle.
			registry.record(None, process::Process::from_pid(pid), background);
		}
	})
}

/// Build the observer a run hands to brush. With no CPU budget this is the
/// bare registry, keeping the uncapped path allocation-identical to before.
fn spawn_observer(
	registry: Arc<process::SpawnRegistry>,
	budget: Option<Arc<BudgetGroup>>,
) -> Arc<dyn SpawnObserver> {
	match budget {
		None => registry,
		Some(_) => Arc::new(RunSpawnObserver { registry, budget }),
	}
}

/// The per-run budget group, resolved from the session's budget name. With
/// no CPU budget this is the bare registry, keeping the uncapped path
/// allocation-identical to before.
fn spawn_budget_for(run_config: &ShellRunConfig) -> Option<Arc<BudgetGroup>> {
	run_config
		.cpu_budget_id
		.as_deref()
		.and_then(cpu_budget::budget_group)
}

// Escalating TERM -> KILL waves over the processes this run spawned, scoped via
// the per-run `SpawnRegistry`. The kill set is rebuilt each wave so a child
// spawned in a grace window — or a grandchild whose recorded parent already
// exited but whose process group is still live — is still reaped, and the loop
// stops as soon as the run's whole tree is gone. Scoping to the registry (vs a
// process-global descendant diff) is what keeps a cancel from reaping a
// concurrent run's children in a shared host process.
async fn terminate_run(registry: &process::SpawnRegistry) {
	#[cfg(windows)]
	if registry.windows_job.stop() {
		return;
	}

	const WAVES: u32 = 3;
	let mut saw_targets = false;
	for wave in 0..WAVES {
		let targets = registry.build_targets();
		if targets.is_empty() {
			if saw_targets || wave + 1 == WAVES {
				return;
			}
		} else {
			saw_targets = true;
			let signal = if wave == 0 {
				process::TERM_SIGNAL
			} else {
				process::KILL_SIGNAL
			};
			targets.signal(signal);
		}
		if wave + 1 < WAVES {
			let pause = if wave == 0 {
				Duration::from_millis(75)
			} else {
				Duration::from_millis(150)
			};
			time::sleep(pause).await;
		}
	}
}

fn terminate_background_jobs(shell: &mut BrushShell) {
	#[cfg(not(windows))]
	let mut targets = process::TerminationTargets::new();
	for job in &mut shell.jobs_mut().jobs {
		job.abort_internal_tasks();
		// On Windows the run job owns external processes. Do not reopen a
		// job table PID here after its process may have exited.
		#[cfg(not(windows))]
		{
			if let Some(pgid) = job.process_group_id() {
				targets.add_pgid(pgid);
			}
			if let Some(pid) = job.representative_pid() {
				targets.add_pid(pid);
			}
		}
	}
	#[cfg(not(windows))]
	{
		if targets.is_empty() {
			// Shell-internal jobs were aborted above. Pure descendant cleanup is
			// handled by `process_cancel_bridge` while the cancel was in flight;
			// without job-tracked pgids or pids there is nothing else to signal here.
			return;
		}

		targets.signal(process::TERM_SIGNAL);
		tokio::spawn(async move {
			time::sleep(Duration::from_millis(150)).await;
			targets.signal(process::KILL_SIGNAL);
		});
	}
}

/// Apply per-command environment variables onto a freshly pushed
/// `Command` scope. Returns `true` when a scope was pushed (so the caller
/// can pop it after the command runs), `false` when there were no vars and
/// the existing scopes remain untouched.
fn apply_command_env(
	shell: &mut BrushShell,
	env: Option<&HashMap<String, String>>,
) -> Result<bool> {
	let Some(env) = env else {
		return Ok(false);
	};
	shell.env_mut().push_scope(EnvironmentScope::Command);
	for (key, value) in env {
		let normalized_key = normalize_env_key(key);
		if should_skip_env_var(normalized_key) {
			continue;
		}
		let mut var = ShellVariable::new(ShellValue::String(value.clone()));
		var.export();
		if let Err(err) = shell
			.env_mut()
			.add(normalized_key, var, EnvironmentScope::Command)
		{
			let _ = shell.env_mut().pop_scope(EnvironmentScope::Command);
			return Err(Error::msg(format!("Failed to set env: {err}")));
		}
	}
	Ok(true)
}

/// Define `env` as a shell variable expanding to the literal `$env` so that
/// brush-core's POSIX parameter expansion preserves PowerShell-style
/// `$env:NAME` references when commands are dispatched through brush to a
/// PowerShell (or any) subprocess. The variable is not exported, so it only
/// influences brush's own expansion; the child process environment is
/// unaffected.
///
/// User-driven assignments (`env=prod; echo "$env:8080"`) push their own
/// binding in the command scope and shadow this global default, preserving
/// the bash POSIX contract for callers that genuinely use a variable named
/// `env`.
fn apply_env_fallback(shell: &mut BrushShell) -> Result<()> {
	if shell.env().get("env").is_some() {
		return Ok(());
	}
	let var = ShellVariable::new(ShellValue::String("$env".to_string()));
	shell
		.env_mut()
		.set_global("env", var)
		.map_err(|err| Error::msg(format!("Failed to set env fallback: {err}")))
}

fn is_macos_malloc_stack_logging_var(key: &str) -> bool {
	matches!(key, "MallocStackLogging" | "MallocStackLoggingNoCompact")
}

fn should_skip_env_var(key: &str) -> bool {
	if key.starts_with("BASH_FUNC_") && key.ends_with("%%") {
		return true;
	}
	if is_macos_malloc_stack_logging_var(key) {
		return true;
	}

	matches!(
		key,
		"BASH_ENV"
			| "ENV"
			| "HISTFILE"
			| "HISTTIMEFORMAT"
			| "HISTCMD"
			| "PS0"
			| "PS1"
			| "PS2"
			| "PS4"
			| "BRUSH_PS_ALT"
			| "READLINE_LINE"
			| "READLINE_POINT"
			| "BRUSH_VERSION"
			| "BASH"
			| "BASHOPTS"
			| "BASH_ALIASES"
			| "BASH_ARGV0"
			| "BASH_CMDS"
			| "BASH_SOURCE"
			| "BASH_SUBSHELL"
			| "BASH_VERSINFO"
			| "BASH_VERSION"
			| "SHELLOPTS"
			| "SHLVL"
			| "SHELL"
			| "COMP_WORDBREAKS"
			| "DIRSTACK"
			| "EPOCHREALTIME"
			| "EPOCHSECONDS"
			| "FUNCNAME"
			| "GROUPS"
			| "IFS"
			| "LINENO"
			| "MACHTYPE"
			| "OSTYPE"
			| "OPTERR"
			| "OPTIND"
			| "PIPESTATUS"
			| "PPID"
			| "PWD"
			| "OLDPWD"
			| "RANDOM"
			| "SRANDOM"
			| "SECONDS"
			| "UID"
			| "EUID"
			| "HOSTNAME"
			| "HOSTTYPE"
	)
}

fn ensure_trailing_newline_for_heredoc(command: &mut String) {
	if command.ends_with('\n') || !command.as_bytes().windows(2).any(|window| window == b"<<") {
		return;
	}
	command.push('\n');
}

const fn session_keepalive(result: &ExecutionResult) -> bool {
	match result.next_control_flow {
		ExecutionControlFlow::Normal => true,
		ExecutionControlFlow::BreakLoop { .. } => false,
		ExecutionControlFlow::ContinueLoop { .. } => false,
		ExecutionControlFlow::ReturnFromFunctionOrScript => false,
		ExecutionControlFlow::ExitShell => false,
	}
}

enum OutputRead {
	Streaming,
	Buffered(BufferedOutput),
}

struct BufferedOutput {
	text:        String,
	input_bytes: usize,
	exceeded:    bool,
	incomplete:  bool,
}

async fn read_output(
	reader: fs::File,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
) {
	const BUF: usize = 65536;
	let mut buf = vec![0u8; BUF];
	let mut decoder = OutputDecoder::new();

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return;
	};
	#[cfg(windows)]
	let mut reader = reader;
	#[cfg(windows)]
	let mut poll_count = 0u32;
	#[cfg(windows)]
	let mut drain_remaining = None;
	#[cfg(not(any(unix, windows)))]
	let reader = tokio::fs::File::from_std(reader);
	#[cfg(not(any(unix, windows)))]
	tokio::pin!(reader);

	loop {
		#[cfg(unix)]
		let n = {
			let Ok(mut readiness) = (tokio::select! {
				ready = reader.readable() => ready,
				() = cancel_token.cancelled() => break,
			}) else {
				break;
			};
			match readiness.try_io(|inner| read_nonblocking(inner.get_ref(), &mut buf)) {
				Ok(Ok(0)) => break,
				Ok(Ok(n)) => n,
				Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
				Ok(Err(_)) => break,
				Err(_would_block) => continue,
			}
		};
		#[cfg(windows)]
		let Ok(Some(n)) = read_output_pipe_chunk_windows(
			&mut reader,
			&mut buf,
			&cancel_token,
			&mut poll_count,
			&mut drain_remaining,
		)
		.await
		else {
			break;
		};
		#[cfg(not(any(unix, windows)))]
		let n = {
			let read_future = reader.read(&mut buf);
			tokio::pin!(read_future);
			match tokio::select! {
				res = &mut read_future => res,
				() = cancel_token.cancelled() => break,
			} {
				Ok(0) => break, // EOF
				Ok(n) => n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(_) => break,
			}
		};
		if n > 0 {
			let _ = activity.try_send(());
			let text = decoder.push(&buf[..n]);
			if !text.is_empty() {
				emit_chunk(&text, on_chunk.as_ref()).await;
			}
		}
	}

	let rest = decoder.finish();
	if !rest.is_empty() {
		emit_chunk(&rest, on_chunk.as_ref()).await;
	}
}

// A task abort drops this guard before its JoinHandle finishes. Keep the raw
// capture outside the task, without copying it on each callback.
#[derive(Default)]
struct BufferedCapture {
	bytes:       Vec<u8>,
	input_bytes: usize,
	exceeded:    bool,
}

impl BufferedCapture {
	fn into_output(self) -> BufferedOutput {
		BufferedOutput {
			text:        decode_bytes(&self.bytes),
			input_bytes: self.input_bytes,
			exceeded:    self.exceeded,
			incomplete:  false,
		}
	}
}

struct BufferedCaptureGuard {
	capture: BufferedCapture,
	partial: Option<Arc<std::sync::Mutex<Option<BufferedCapture>>>>,
}

impl Drop for BufferedCaptureGuard {
	fn drop(&mut self) {
		if let Some(partial) = &self.partial {
			*partial
				.lock()
				.unwrap_or_else(std::sync::PoisonError::into_inner) = Some(std::mem::take(&mut self.capture));
		}
	}
}

/// The capture an aborted reader left in its partial slot. The reader stopped
/// before EOF, so the pipe may still hold unread bytes and the prefix is
/// incomplete.
fn take_partial_capture(
	partial: &std::sync::Mutex<Option<BufferedCapture>>,
) -> Option<BufferedOutput> {
	let capture = partial
		.lock()
		.unwrap_or_else(std::sync::PoisonError::into_inner)
		.take()?;
	Some(BufferedOutput { incomplete: true, ..capture.into_output() })
}

#[cfg(test)]
async fn read_output_buffered(
	reader: fs::File,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
	max_capture_bytes: usize,
) -> BufferedOutput {
	read_output_buffered_with_capture(
		reader,
		on_chunk,
		cancel_token,
		activity,
		max_capture_bytes,
		None,
	)
	.await
}

async fn read_output_buffered_with_capture(
	reader: fs::File,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
	max_capture_bytes: usize,
	partial_capture: Option<Arc<std::sync::Mutex<Option<BufferedCapture>>>>,
) -> BufferedOutput {
	const BUF: usize = 65536;
	let mut buf = vec![0u8; BUF];
	let mut capture =
		BufferedCaptureGuard { capture: BufferedCapture::default(), partial: partial_capture };
	let mut decoder = OutputDecoder::new();

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return BufferedOutput {
			text:        String::new(),
			input_bytes: 0,
			exceeded:    true,
			incomplete:  false,
		};
	};
	#[cfg(windows)]
	let mut reader = reader;
	#[cfg(windows)]
	let mut poll_count = 0u32;
	#[cfg(windows)]
	let mut drain_remaining = None;
	#[cfg(not(any(unix, windows)))]
	let reader = tokio::fs::File::from_std(reader);
	#[cfg(not(any(unix, windows)))]
	tokio::pin!(reader);

	// Set only when the pipe reports EOF. A read error or a cancel leaves it false,
	// so the capture stays incomplete.
	let mut reached_eof = false;
	loop {
		#[cfg(unix)]
		let n = {
			let Ok(mut readiness) = (tokio::select! {
				ready = reader.readable() => ready,
				() = cancel_token.cancelled() => break,
			}) else {
				break;
			};
			match readiness.try_io(|inner| read_nonblocking(inner.get_ref(), &mut buf)) {
				Ok(Ok(0)) => {
					reached_eof = true;
					break;
				},
				Ok(Ok(n)) => n,
				Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
				Ok(Err(_)) => break,
				Err(_would_block) => continue,
			}
		};
		#[cfg(windows)]
		let n = match read_output_pipe_chunk_windows(
			&mut reader,
			&mut buf,
			&cancel_token,
			&mut poll_count,
			&mut drain_remaining,
		)
		.await
		{
			Ok(Some(n)) => n,
			// The helper returns no chunk both at EOF and on cancel. Only a stop that was
			// not cancelled is EOF; a cancelled stop may leave unread bytes.
			Ok(None) if !cancel_token.is_cancelled() => {
				reached_eof = true;
				break;
			},
			Ok(None) | Err(_) => break,
		};
		#[cfg(not(any(unix, windows)))]
		let n = {
			let read_future = reader.read(&mut buf);
			tokio::pin!(read_future);
			match tokio::select! {
				res = &mut read_future => res,
				() = cancel_token.cancelled() => break,
			} {
				Ok(0) => {
					reached_eof = true;
					break;
				},
				Ok(n) => n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(_) => break,
			}
		};
		if n > 0 {
			let _ = activity.try_send(());
			capture.capture.input_bytes = capture.capture.input_bytes.saturating_add(n);
		}
		if !capture.capture.exceeded {
			if capture.capture.bytes.len().saturating_add(n) > max_capture_bytes {
				capture.capture.exceeded = true;
			} else {
				capture.capture.bytes.extend_from_slice(&buf[..n]);
			}
		}

		let text = decoder.push(&buf[..n]);
		if !text.is_empty() {
			emit_chunk(&text, on_chunk.as_ref()).await;
		}
	}

	let rest = decoder.finish();
	if !rest.is_empty() {
		emit_chunk(&rest, on_chunk.as_ref()).await;
	}

	// Only EOF proves the pipe holds no unread bytes. A cancel that lands during
	// the final flush callback comes after EOF, so the capture stays complete.
	let incomplete = !reached_eof;
	BufferedOutput { incomplete, ..std::mem::take(&mut capture.capture).into_output() }
}

#[cfg(unix)]
fn register_nonblocking_pipe(reader: fs::File) -> io::Result<tokio::io::unix::AsyncFd<fs::File>> {
	set_nonblocking(&reader)?;
	tokio::io::unix::AsyncFd::new(reader)
}

#[cfg(unix)]
fn set_nonblocking<T: std::os::fd::AsRawFd>(file: &T) -> io::Result<()> {
	let fd = file.as_raw_fd();
	// SAFETY: `fd` is owned by `file` and remains valid for the duration of
	// these `fcntl` calls.
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	if flags < 0 {
		return Err(io::Error::last_os_error());
	}
	if flags & libc::O_NONBLOCK != 0 {
		return Ok(());
	}

	// SAFETY: `fd` remains valid here and we are only toggling `O_NONBLOCK`.
	let result = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
	if result < 0 {
		Err(io::Error::last_os_error())
	} else {
		Ok(())
	}
}

#[cfg(unix)]
fn read_nonblocking<T: std::os::fd::AsRawFd>(file: &T, buf: &mut [u8]) -> io::Result<usize> {
	// SAFETY: `buf` is writable for `buf.len()` bytes, and the raw fd obtained
	// from `file` stays valid for the duration of the syscall.
	let read = unsafe { libc::read(file.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
	if read < 0 {
		Err(io::Error::last_os_error())
	} else {
		Ok(read as usize)
	}
}

/// Forward one decoded chunk to the streaming callback, honouring channel
/// backpressure: on a bounded channel (the veyyon-natives JS bridge) the send
/// parks until the consumer frees a slot — which parks the pipe reader and,
/// transitively, the child on its stdout/stderr pipe — so a fast producer
/// can never buffer unbounded output in memory (#4078). A disconnected
/// receiver (consumer gone) fails immediately, so the pipe keeps draining
/// and the child never wedges on a full pipe.
async fn emit_chunk(text: &str, callback: Option<&Sender<String>>) {
	if let Some(callback) = callback {
		let _ = callback.send_async(text.to_string()).await;
	}
}

/// The raw prefix of a capture that stopped before EOF, cut back to `max_bytes`
/// on a character boundary.
fn bounded_prefix(mut text: String, max_bytes: usize) -> String {
	if text.len() > max_bytes {
		let mut end = max_bytes;
		while !text.is_char_boundary(end) {
			end -= 1;
		}
		text.truncate(end);
	}
	text
}

fn pipe_to_files(label: &str) -> Result<(fs::File, fs::File)> {
	let (r, w) =
		os_pipe::pipe().map_err(|err| Error::msg(format!("Failed to create {label} pipe: {err}")))?;

	#[cfg(unix)]
	let (r, w): (fs::File, fs::File) = {
		use std::os::unix::io::{FromRawFd, IntoRawFd};
		let r = r.into_raw_fd();
		let w = w.into_raw_fd();
		// SAFETY: We just obtained these fds from os_pipe and own them exclusively.
		unsafe { (FromRawFd::from_raw_fd(r), FromRawFd::from_raw_fd(w)) }
	};

	#[cfg(windows)]
	let (r, w): (fs::File, fs::File) = {
		use std::os::windows::io::{FromRawHandle, IntoRawHandle};
		let r = r.into_raw_handle();
		let w = w.into_raw_handle();
		// SAFETY: We just obtained these handles from os_pipe and own them exclusively.
		unsafe { (FromRawHandle::from_raw_handle(r), FromRawHandle::from_raw_handle(w)) }
	};

	Ok((r, w))
}

#[derive(Parser)]
#[command(disable_help_flag = true)]
struct SleepCommand {
	#[arg(required = true)]
	durations: Vec<String>,
}

impl builtins::Command for SleepCommand {
	type Error = brush_core::Error;

	fn execute<SE: brush_core::ShellExtensions>(
		&self,
		context: ExecutionContext<'_, SE>,
	) -> impl Future<Output = std::result::Result<ExecutionResult, brush_core::Error>> + Send {
		let durations = self.durations.clone();
		async move {
			if context.is_cancelled() {
				return Ok(ExecutionExitCode::Interrupted.into());
			}
			let mut total = Duration::from_millis(0);
			for duration in &durations {
				let Some(parsed) = parse_duration(duration) else {
					let _ = writeln!(context.stderr(), "sleep: invalid time interval '{duration}'");
					return Ok(ExecutionResult::new(1));
				};
				total += parsed;
			}
			let sleep = time::sleep(total);
			tokio::pin!(sleep);
			if let Some(cancel_token) = context.cancel_token() {
				tokio::select! {
					() = &mut sleep => Ok(ExecutionResult::success()),
					() = cancel_token.cancelled() => Ok(ExecutionExitCode::Interrupted.into()),
				}
			} else {
				sleep.await;
				Ok(ExecutionResult::success())
			}
		}
	}
}

#[derive(Parser)]
#[command(disable_help_flag = true)]
struct TimeoutCommand {
	#[arg(required = true)]
	duration: String,
	#[arg(required = true, num_args = 1.., trailing_var_arg = true)]
	command:  Vec<String>,
}

impl builtins::Command for TimeoutCommand {
	type Error = brush_core::Error;

	fn execute<SE: brush_core::ShellExtensions>(
		&self,
		context: ExecutionContext<'_, SE>,
	) -> impl Future<Output = std::result::Result<ExecutionResult, brush_core::Error>> + Send {
		let duration = self.duration.clone();
		let command = self.command.clone();
		async move {
			if context.is_cancelled() {
				return Ok(ExecutionExitCode::Interrupted.into());
			}
			let Some(timeout) = parse_duration(&duration) else {
				let _ = writeln!(context.stderr(), "timeout: invalid time interval '{duration}'");
				return Ok(ExecutionResult::new(125));
			};
			if command.is_empty() {
				let _ = writeln!(context.stderr(), "timeout: missing command");
				return Ok(ExecutionResult::new(125));
			}

			let child_cancel = CancellationToken::new();
			let mut params = context.params.clone();
			params.process_group_policy = ProcessGroupPolicy::NewProcessGroup;
			params.set_cancel_token(child_cancel.clone());

			let mut command_line = String::new();
			for (idx, arg) in command.iter().enumerate() {
				if idx > 0 {
					command_line.push(' ');
				}
				command_line.push_str(&quote_arg(arg));
			}

			let cancel_token = context.cancel_token();
			let source_info = SourceInfo::from("veyyon-natives:timeout");
			let run_future = context
				.shell
				.run_string(command_line, &source_info, &params);
			tokio::pin!(run_future);

			if let Some(cancel_token) = cancel_token {
				tokio::select! {
					result = &mut run_future => result,
					() = time::sleep(timeout) => {
						child_cancel.cancel();
						// Wait briefly for the child to exit after cancellation.
						let _ = time::timeout(Duration::from_secs(2), &mut run_future).await;
						Ok(ExecutionResult::new(124))
					},
					() = cancel_token.cancelled() => {
						child_cancel.cancel();
						Ok(ExecutionExitCode::Interrupted.into())
					},
				}
			} else {
				tokio::select! {
					result = &mut run_future => result,
					() = time::sleep(timeout) => {
						child_cancel.cancel();
						// Wait briefly for the child to exit after cancellation.
						let _ = time::timeout(Duration::from_secs(2), &mut run_future).await;
						Ok(ExecutionResult::new(124))
					},
				}
			}
		}
	}
}

#[derive(Parser)]
#[command(disable_help_flag = true)]
struct NohupCommand {
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true)]
	command: Vec<String>,
}

impl builtins::Command for NohupCommand {
	type Error = brush_core::Error;

	fn execute<SE: brush_core::ShellExtensions>(
		&self,
		context: ExecutionContext<'_, SE>,
	) -> impl Future<Output = std::result::Result<ExecutionResult, brush_core::Error>> + Send {
		let command = self.command.clone();
		async move {
			if context.is_cancelled() {
				return Ok(ExecutionExitCode::Interrupted.into());
			}
			// coreutils `nohup` with no operand fails with exit code 125.
			if command.is_empty() {
				let _ = writeln!(context.stderr(), "nohup: missing operand");
				return Ok(ExecutionResult::new(125));
			}

			// `nohup <cmd>` (foreground) runs the operand directly and surfaces its
			// exit status — the contract pinned by
			// `nohup_builtin_propagates_command_exit_code`. Persistence across the
			// host's teardown is a *background* concern that never reaches this
			// builtin: the agent writes `nohup <server> &`, and brush's
			// `transparent_background_wrapper` unwraps that to spawn the operand
			// directly with `detach_reparent`, double-forking it out of the shell's
			// descendant tree (see `execute_external_command` / `detach_session_reparent`).
			// Like coreutils, we run the operand here; we only differ by not masking
			// SIGHUP (see `nohup_builtin_does_not_mask_sighup`).
			let mut command_line = String::new();
			for (idx, arg) in command.iter().enumerate() {
				if idx > 0 {
					command_line.push(' ');
				}
				command_line.push_str(&quote_arg(arg));
			}

			let mut params = context.params.clone();
			params.process_group_policy = ProcessGroupPolicy::NewProcessGroup;
			let source_info = SourceInfo::from("veyyon-natives:nohup");
			context
				.shell
				.run_string(command_line, &source_info, &params)
				.await
		}
	}
}
fn parse_duration(input: &str) -> Option<Duration> {
	let trimmed = input.trim();
	if trimmed.is_empty() {
		return None;
	}
	let (number, multiplier) = match trimmed.chars().last()? {
		's' => (&trimmed[..trimmed.len() - 1], 1.0),
		'm' => (&trimmed[..trimmed.len() - 1], 60.0),
		'h' => (&trimmed[..trimmed.len() - 1], 3600.0),
		'd' => (&trimmed[..trimmed.len() - 1], 86400.0),
		ch if ch.is_ascii_alphabetic() => return None,
		_ => (trimmed, 1.0),
	};
	let value = number.parse::<f64>().ok()?;
	if value.is_sign_negative() {
		return None;
	}
	let millis = value * multiplier * 1000.0;
	if !millis.is_finite() || millis < 0.0 {
		return None;
	}
	Some(Duration::from_millis(millis.round() as u64))
}

fn quote_arg(arg: &str) -> String {
	if arg.is_empty() {
		return "''".to_string();
	}
	let safe = arg
		.chars()
		.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '/' | ':' | '+'));
	if safe {
		return arg.to_string();
	}
	let escaped = arg.replace('\'', "'\"'\"'");
	format!("'{escaped}'")
}

/// Reads a boolean "disable" flag for the uutils builtins from the session
/// environment (preferred) then the process environment, mirroring the nohup
/// builtin gate. Truthy = present and not "", "0", or "false".
fn uutils_env_disabled(config: &ShellConfig, key: &str) -> bool {
	let raw = config
		.session_env
		.as_ref()
		.and_then(|env| env.get(key).cloned())
		.or_else(|| std::env::var(key).ok());
	matches!(raw.as_deref(), Some(value) if !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false"))
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Drives the buffered reader into a callback that never receives, then
	/// aborts it the way the post-exit path aborts a parked reader. Returns the
	/// partial capture from the slot.
	async fn abort_reader_parked_on_callback(
		bytes: &[u8],
		max_capture_bytes: usize,
	) -> BufferedOutput {
		use std::io::Write as _;

		let (reader, mut writer) = pipe_to_files("test").expect("test pipe should be created");
		writer.write_all(bytes).expect("write to test pipe");
		writer.flush().expect("flush test pipe");
		let (activity_tx, activity_rx) = flume::bounded::<()>(1);
		// Held open and never received: the first chunk parks the reader.
		let (callback_tx, _callback_rx) = flume::bounded::<String>(0);
		let partial = Arc::new(std::sync::Mutex::new(None));
		let mut reader_handle = tokio::spawn(read_output_buffered_with_capture(
			reader,
			Some(callback_tx),
			CancellationToken::new(),
			activity_tx,
			max_capture_bytes,
			Some(partial.clone()),
		));
		// The reader sends activity before it extends the capture, and it parks in the
		// callback within the same poll. An abort after this signal therefore lands
		// after both.
		time::timeout(Duration::from_secs(5), activity_rx.recv_async())
			.await
			.expect("reader must report the bytes it read")
			.expect("activity channel must stay open");
		reader_handle.abort();
		let joined = time::timeout(Duration::from_secs(5), &mut reader_handle)
			.await
			.expect("aborted reader must finish");
		assert!(joined.is_err_and(|err| err.is_cancelled()), "abort must cancel the reader task");
		drop(writer);
		take_partial_capture(&partial).expect("aborted reader must leave its partial capture")
	}

	/// A reader parked in its callback has already read and captured its bytes.
	/// An abort keeps that text and count. The recovered capture is incomplete
	/// because the pipe never hit EOF.
	#[tokio::test(flavor = "multi_thread")]
	async fn aborted_reader_keeps_bytes_it_captured_before_parking() {
		let captured = abort_reader_parked_on_callback(b"retained-output", 1024).await;
		assert_eq!(captured.text, "retained-output");
		assert_eq!(captured.input_bytes, 15);
		assert!(!captured.exceeded);
		assert!(captured.incomplete, "an aborted reader that never saw EOF must be incomplete");
	}

	/// The same abort past the capture limit keeps the byte count and drops the
	/// text.
	#[tokio::test(flavor = "multi_thread")]
	async fn aborted_reader_over_capture_limit_keeps_count_without_text() {
		let captured = abort_reader_parked_on_callback(b"retained-output", 1).await;
		assert_eq!(captured.input_bytes, 15);
		assert!(captured.exceeded);
		assert!(captured.text.is_empty(), "capture must not exceed its byte limit");
		assert!(captured.incomplete);
	}

	/// A consumer that stops receiving after the first chunk parks the reader
	/// while later bytes stay unread in the pipe. The abort must not report
	/// that prefix as a complete capture.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn stalled_consumer_marks_an_aborted_capture_incomplete() {
		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create session");
		let params = session.shell.default_exec_params();
		let (sender, _receiver) = flume::bounded::<String>(0);
		let output = time::timeout(
			Duration::from_secs(10),
			run_shell_command_once(
				&mut session,
				"printf a; sleep 1; printf b".to_owned(),
				params,
				Some(sender),
				CancellationToken::new(),
				Arc::new(process::SpawnRegistry::new()),
				None,
				CommandCaptureMode::Buffered { max_capture_bytes: 1024 },
			),
		)
		.await
		.expect("reader shutdown must remain bounded")
		.expect("command should succeed");
		let captured = output
			.buffered
			.expect("aborted reader must return its partial capture");
		assert_eq!(captured.text, "a");
		assert_eq!(captured.input_bytes, 1);
		assert!(
			captured.incomplete,
			"bytes left unread in the pipe must mark the capture incomplete"
		);
	}

	/// A cooperative cancel stops the reader while the pipe is still open, so
	/// the bytes read so far are a prefix. The cancelled token makes the reader
	/// exit on its next wait whether or not the pending bytes were read first,
	/// so this holds without any timing assumption.
	#[tokio::test(flavor = "multi_thread")]
	async fn cancelled_open_pipe_capture_is_incomplete() {
		use std::io::Write as _;

		let (reader, mut writer) = pipe_to_files("test").expect("test pipe should be created");
		writer.write_all(b"ok").expect("write to test pipe");
		writer.flush().expect("flush test pipe");
		let cancel = CancellationToken::new();
		cancel.cancel();
		let (activity_tx, _activity_rx) = flume::bounded(1);
		let output = time::timeout(
			Duration::from_secs(5),
			read_output_buffered(reader, None, cancel, activity_tx, 1 << 20),
		)
		.await
		.expect("cancelled reader must return while the pipe is still open");
		drop(writer);
		assert!(
			output.incomplete,
			"a cancelled reader that never saw EOF must mark the capture incomplete"
		);
	}

	/// A reader that reaches EOF holds the whole output. The capture must stay
	/// complete, or the callers would reject every normal command.
	#[tokio::test(flavor = "multi_thread")]
	async fn eof_capture_is_complete() {
		let (streamed, output) = buffered_read_of(&[b"ok"]).await;
		assert_eq!(streamed, "ok");
		assert_eq!(output.text, "ok");
		assert!(!output.incomplete, "a capture that reached EOF is complete");
	}

	/// The reader reaches EOF and parks in the final `decoder.finish` callback,
	/// which flushes the trailing invalid UTF-8 byte. A cancel that lands while
	/// that callback is parked comes after EOF, so the complete output must
	/// stay complete.
	#[tokio::test(flavor = "multi_thread")]
	async fn cancel_during_final_flush_callback_after_eof_stays_complete() {
		use std::io::Write as _;

		let (reader, mut writer) = pipe_to_files("test").expect("test pipe should be created");
		// "ok" decodes at once. The trailing incomplete sequence waits for EOF to flush
		// it.
		writer.write_all(b"ok\xE2\x82").expect("write to test pipe");
		writer.flush().expect("flush test pipe");
		drop(writer);
		let (callback_tx, callback_rx) = flume::bounded::<String>(0);
		let (activity_tx, _activity_rx) = flume::bounded::<()>(1);
		let cancel = CancellationToken::new();
		let mut reader_handle = tokio::spawn(read_output_buffered_with_capture(
			reader,
			Some(callback_tx),
			cancel.clone(),
			activity_tx,
			1024,
			None,
		));
		let first = time::timeout(Duration::from_secs(5), callback_rx.recv_async())
			.await
			.expect("reader must deliver the decoded prefix")
			.expect("callback channel must stay open");
		assert_eq!(first, "ok");
		// Receiving the replacement proves EOF reached the final decoder flush. The
		// zero-capacity callback rendezvous keeps the reader there until this
		// receive, so cancellation is late.
		let flushed = time::timeout(Duration::from_secs(5), callback_rx.recv_async())
			.await
			.expect("final flush callback must deliver the replacement")
			.expect("callback channel must stay open");
		assert_eq!(flushed, "\u{FFFD}");
		cancel.cancel();
		let output = time::timeout(Duration::from_secs(5), &mut reader_handle)
			.await
			.expect("reader must finish after its callback drains")
			.expect("reader task must not panic");
		assert_eq!(output.text, "ok\u{FFFD}");
		assert!(!output.incomplete, "a capture that reached EOF stays complete after a late cancel");
	}

	/// Minimizer config that sends the stalled-capture commands below down the
	/// buffered path.
	#[cfg(unix)]
	fn printf_minimizer_config(root: &std::path::Path) -> minimizer::MinimizerConfig {
		minimizer::MinimizerConfig::from_options(&printf_minimizer(
			&root.join("minimizer.toml"),
			None,
		))
	}

	#[cfg(unix)]
	fn shell_run_config(command: &str, minimizer: minimizer::MinimizerConfig) -> ShellRunConfig {
		ShellRunConfig {
			command:       command.to_owned(),
			cwd:           None,
			env:           None,
			minimizer:     Some(minimizer),
			cpu_budget_id: None,
		}
	}

	#[cfg(unix)]
	async fn stalled_shell_session(minimizer: &minimizer::MinimizerConfig) -> ShellSessionCore {
		let config = ShellConfig {
			session_env:   None,
			snapshot_path: None,
			minimizer:     Some(minimizer.clone()),
		};
		create_session(&config).await.expect("create session")
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn single_stalled_capture_keeps_result_and_raw_prefix() {
		let _guard = shell_test_lock().lock().await;
		let root = unique_temp_dir("stalled-single");
		let minimizer = printf_minimizer_config(&root);
		let command = "printf a";
		assert_eq!(
			minimizer::engine::mode_for(command, &minimizer),
			minimizer::engine::MinimizerMode::WholeCommand,
			"a filtered simple command must take the buffered whole-command path"
		);
		let mut session = stalled_shell_session(&minimizer).await;
		let run = shell_run_config(command, minimizer);
		// A zero-capacity channel with no receiver parks the reader on its first chunk.
		let (sender, _receiver) = flume::bounded::<String>(0);
		let output = time::timeout(
			Duration::from_secs(10),
			run_shell_command_single(
				&mut session,
				&run,
				Some(sender),
				CancellationToken::new(),
				Arc::new(process::SpawnRegistry::new()),
				None,
				minimizer::engine::MinimizerMode::WholeCommand,
			),
		)
		.await
		.expect("execution must stay bounded")
		.expect("a stalled capture must return the command's result");
		assert_eq!(exit_code(&output.result), 0, "the command succeeded");
		assert!(
			output.output_incomplete,
			"bytes left unread in the pipe must mark the capture incomplete"
		);
		assert_eq!(
			output.captured_output.as_deref(),
			Some("a"),
			"the raw prefix read so far is retained"
		);
		assert!(output.minimized.is_none(), "an incomplete capture is never minimized");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_stalled_capture_keeps_retained_segments_in_prefix() {
		let _guard = shell_test_lock().lock().await;
		let root = unique_temp_dir("stalled-segmented");
		let minimizer = printf_minimizer_config(&root);
		let command = "printf a && printf b && printf c";
		assert_eq!(
			minimizer::engine::mode_for(command, &minimizer),
			minimizer::engine::MinimizerMode::SegmentedChain,
			"a chain of filterable simple commands must take the segmented path"
		);
		let mut session = stalled_shell_session(&minimizer).await;
		let run = shell_run_config(command, minimizer);
		// The first segment's chunk fills the single slot and is never received, so the
		// second segment's chunk parks its reader.
		let (sender, _receiver) = flume::bounded::<String>(1);
		let output = time::timeout(
			Duration::from_secs(10),
			run_shell_command_segmented_chain(
				&mut session,
				&run,
				Some(sender),
				CancellationToken::new(),
				Arc::new(process::SpawnRegistry::new()),
				None,
			),
		)
		.await
		.expect("execution must stay bounded")
		.expect("a stalled chain must return the last segment's result");
		assert_eq!(exit_code(&output.result), 0, "the last segment succeeded");
		assert!(output.output_incomplete, "the stalled segment must mark the capture incomplete");
		assert_eq!(
			output.captured_output.as_deref(),
			Some("abc"),
			"capture shutdown must not skip later segments"
		);
		assert!(output.minimized.is_none(), "an incomplete chain is never minimized");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn public_stalled_capture_returns_result_with_raw_prefix() {
		let _guard = shell_test_lock().lock().await;
		let root = unique_temp_dir("stalled-public");
		let options = ShellExecuteOptions {
			command: "printf a".to_owned(),
			minimizer: Some(printf_minimizer(&root.join("minimizer.toml"), None)),
			..Default::default()
		};
		let (sender, _receiver) = flume::bounded::<String>(0);
		let output = time::timeout(
			Duration::from_secs(10),
			execute_shell(options, Some(sender), CancelToken::default()),
		)
		.await
		.expect("execution must stay bounded")
		.expect("a stalled capture must return the command's result");
		assert_eq!(output.exit_code, Some(0));
		assert!(output.output_incomplete, "the stalled capture must be reported incomplete");
		assert_eq!(
			output.captured_output.as_deref(),
			Some("a"),
			"the raw prefix read so far is retained"
		);
		assert!(output.minimized.is_none(), "an incomplete capture is never minimized");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn public_timeout_reports_timed_out_metadata() {
		let _guard = shell_test_lock().lock().await;
		let options = ShellExecuteOptions { command: "sleep 30".to_owned(), ..Default::default() };
		let output = time::timeout(
			Duration::from_secs(20),
			execute_shell(options, None, CancelToken::new(Some(200))),
		)
		.await
		.expect("a timed-out run must return within its bound")
		.expect("a timed-out run must return metadata, not an error");
		assert!(output.timed_out, "the deadline must report timed_out");
		assert!(!output.cancelled, "a timeout is not a user cancel");
		assert_eq!(output.exit_code, None, "a stopped run has no exit code");
		assert!(
			output.captured_output.is_none(),
			"a stopped run keeps no raw prefix unless it was incomplete"
		);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn user_cancel_reports_cancelled_metadata() {
		let _guard = shell_test_lock().lock().await;
		let options = ShellExecuteOptions { command: "sleep 30".to_owned(), ..Default::default() };
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let aborter = tokio::spawn(async move {
			time::sleep(Duration::from_millis(200)).await;
			abort.abort(AbortReason::Signal);
		});
		let output = time::timeout(Duration::from_secs(20), execute_shell(options, None, cancel))
			.await
			.expect("a cancelled run must return within its bound")
			.expect("a cancelled run must return metadata, not an error");
		aborter.await.expect("the abort task must finish");
		assert!(output.cancelled, "a user cancel must report cancelled");
		assert!(!output.timed_out, "a user cancel is not a timeout");
		assert_eq!(output.exit_code, None, "a cancelled run has no exit code");
		assert!(
			output.captured_output.is_none(),
			"a cancelled run keeps no raw prefix unless it was incomplete"
		);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn foreground_success_with_background_pipe_holder_keeps_result() {
		let _guard = shell_test_lock().lock().await;
		let root = unique_temp_dir("background-pipe-holder");
		let minimizer = printf_minimizer_config(&root);
		// The background `sleep` inherits the output pipe and outlives the foreground
		// `printf`.
		let command = "sleep 30 & printf a";
		let mut session = stalled_shell_session(&minimizer).await;
		let run = shell_run_config(command, minimizer);
		let result = time::timeout(
			Duration::from_secs(20),
			run_shell_command_single(
				&mut session,
				&run,
				None,
				CancellationToken::new(),
				Arc::new(process::SpawnRegistry::new()),
				None,
				minimizer::engine::MinimizerMode::WholeCommand,
			),
		)
		.await;
		terminate_background_jobs(&mut session.shell);
		let output = result
			.expect("execution must stay bounded")
			.expect("a successful foreground command must return its result");
		assert_eq!(exit_code(&output.result), 0, "the foreground command succeeded");
		assert!(
			output.output_incomplete,
			"a pipe still held by a background job must mark the capture incomplete"
		);
		assert_eq!(
			output.captured_output.as_deref(),
			Some("a"),
			"the foreground output read so far is retained"
		);
		assert!(output.minimized.is_none(), "an incomplete capture is never minimized");
	}

	/// The cancelled drain of a regular file is bounded by the bytes left when
	/// the drain starts. Bytes appended after that snapshot must not extend the
	/// drain.
	#[cfg(windows)]
	#[tokio::test]
	async fn cancelled_regular_file_drain_stops_at_snapshot_length() {
		use std::io::Write as _;

		let scratch = veyyon_test_scratch::scratch_dir("cancelled-regular-file-snapshot");
		let path = scratch.join("output.txt");
		fs::write(&path, b"file-output").expect("write fixture");
		let mut reader = fs::File::open(&path).expect("open fixture");
		let cancel = CancellationToken::new();
		cancel.cancel();
		let mut polls = 0;
		let mut remaining = None;
		let mut buf = [0u8; 4];
		let mut output = Vec::new();
		let first =
			read_output_pipe_chunk_windows(&mut reader, &mut buf, &cancel, &mut polls, &mut remaining)
				.await
				.expect("first drain read");
		output.extend_from_slice(&buf[..first.expect("first drain read yields bytes")]);
		let mut appender = fs::OpenOptions::new()
			.append(true)
			.open(&path)
			.expect("open fixture for append");
		appender
			.write_all(b"-late-bytes")
			.expect("append after snapshot");
		while let Some(n) =
			read_output_pipe_chunk_windows(&mut reader, &mut buf, &cancel, &mut polls, &mut remaining)
				.await
				.expect("drain read")
		{
			output.extend_from_slice(&buf[..n]);
		}
		assert_eq!(output, b"file-output", "the drain must stop at the snapshot length");
	}

	/// Drives the helper directly, not the abort path. It proves the cancelled
	/// NotAPipe contract for a regular file and nothing about shutdown.
	#[cfg(windows)]
	#[tokio::test]
	async fn cancelled_not_a_pipe_reader_reads_available_bytes_and_eof() {
		let scratch = veyyon_test_scratch::scratch_dir("cancelled-not-a-pipe");
		let path = scratch.join("output.txt");
		fs::write(&path, b"file-output").expect("write fixture");
		let mut reader = fs::File::open(&path).expect("open fixture");
		let cancel = CancellationToken::new();
		cancel.cancel();
		let mut polls = 0;
		let mut remaining = None;
		let mut buf = [0u8; 4];
		let mut output = Vec::new();
		while let Some(n) =
			read_output_pipe_chunk_windows(&mut reader, &mut buf, &cancel, &mut polls, &mut remaining)
				.await
				.expect("read cancelled regular file")
		{
			output.extend_from_slice(&buf[..n]);
		}
		assert_eq!(output, b"file-output");
	}

	/// The uutils-backed `mkdir` builtin must (1) create directories under the
	/// shell's working directory rather than the host process cwd, (2) route
	/// `-v` output through the command's (here redirected) stdout, and (3)
	/// display the original operand, not the resolved absolute path.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_mkdir_resolves_cwd_and_displays_operand() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-mkdir");
		let tmp_str = tmp.to_str().expect("utf8 temp path");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("set cwd");

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));

		let source_info = SourceInfo::from("veyyon-natives:test");
		let exec = session
			.shell
			.run_string("mkdir -v -p a/b/c rel > out.txt", &source_info, &params)
			.await
			.expect("run_string");
		assert!(matches!(exec.exit_code, ExecutionExitCode::Success), "exit {}", exit_code(&exec));

		// (1) created under the shell working dir, and (2) not leaked into the
		// host process cwd.
		assert!(tmp.join("a/b/c").is_dir(), "nested dirs not created under shell cwd");
		assert!(tmp.join("rel").is_dir(), "rel not created under shell cwd");
		assert!(!std::path::Path::new("a/b/c").exists(), "mkdir leaked into process cwd");

		// (2)+(3): -v output reached the redirected file, names the operand, and
		// does not leak the absolute resolved path.
		let out = std::fs::read_to_string(tmp.join("out.txt")).expect("out.txt");
		assert!(out.contains("'rel'"), "verbose output missing operand `rel`: {out:?}");
		assert!(!out.contains(tmp_str), "verbose output leaked absolute path: {out:?}");
	}

	/// `mkdir --help` and an invalid flag must be handled in-process: rendered
	/// to the command streams and returned as an exit code. The upstream
	/// `uumain` parser calls `std::process::exit`, which would terminate the
	/// whole host (and this test binary); reaching the asserts proves the
	/// vendored `run` entry point bypasses that path.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_mkdir_help_and_bad_flag_do_not_exit_process() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-mkdir-help");
		let tmp_str = tmp.to_str().expect("utf8 temp path");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("set cwd");

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let source_info = SourceInfo::from("veyyon-natives:test");

		let help = session
			.shell
			.run_string("mkdir --help > help.txt", &source_info, &params)
			.await
			.expect("run_string help");
		assert_eq!(exit_code(&help), 0, "mkdir --help should succeed");
		let help_text = std::fs::read_to_string(tmp.join("help.txt")).expect("help.txt");
		assert!(help_text.contains("mkdir"), "help text missing util name: {help_text:?}");

		let bad = session
			.shell
			.run_string("mkdir --no-such-flag 2> err.txt", &source_info, &params)
			.await
			.expect("run_string bad flag");
		assert_ne!(exit_code(&bad), 0, "invalid flag should be a usage error");
		let err_text = std::fs::read_to_string(tmp.join("err.txt")).expect("err.txt");
		assert!(!err_text.is_empty(), "usage error should be reported to stderr");
	}

	/// The uutils-backed `head` builtin must read piped stdin through the
	/// context, read file operands resolved against the shell working directory,
	/// honor the obsolete `-NUM` syntax, and write to the command's (here
	/// redirected) stdout.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_head_streams_stdin_and_reads_files() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-head");
		std::fs::write(tmp.join("data.txt"), "l1\nl2\nl3\nl4\nl5\n").expect("write data");
		let tmp_str = tmp.to_str().expect("utf8 temp path");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("set cwd");

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let source_info = SourceInfo::from("veyyon-natives:test");

		// File operand, resolved against the shell working directory.
		let f = session
			.shell
			.run_string("head -2 data.txt > out_file.txt", &source_info, &params)
			.await
			.expect("run_string file");
		assert_eq!(exit_code(&f), 0, "head file read should succeed");
		assert_eq!(std::fs::read_to_string(tmp.join("out_file.txt")).unwrap(), "l1\nl2\n");

		// Piped stdin (head is the final stage; reads the pipe through the ctx).
		let p = session
			.shell
			.run_string("printf 'a\\nb\\nc\\nd\\n' | head -2 > out_pipe.txt", &source_info, &params)
			.await
			.expect("run_string pipe");
		assert_eq!(exit_code(&p), 0, "head stdin read should succeed");
		assert_eq!(std::fs::read_to_string(tmp.join("out_pipe.txt")).unwrap(), "a\nb\n");

		// Obsolete `-NUM` syntax, normalized by arg_iterate.
		let o = session
			.shell
			.run_string("printf '1\\n2\\n3\\n' | head -1 > out_obs.txt", &source_info, &params)
			.await
			.expect("run_string obsolete");
		assert_eq!(exit_code(&o), 0, "head -1 should succeed");
		assert_eq!(std::fs::read_to_string(tmp.join("out_obs.txt")).unwrap(), "1\n");
	}

	/// `head --help` / invalid flag must be handled in-process (rendered to the
	/// command streams, returned as an exit code) — head has its own `run`
	/// entry point bypassing uutils' process-exiting parser, and literalized
	/// help strings.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_head_help_and_bad_flag_do_not_exit_process() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-head-help");
		let tmp_str = tmp.to_str().expect("utf8 temp path");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("set cwd");

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let source_info = SourceInfo::from("veyyon-natives:test");

		let help = session
			.shell
			.run_string("head --help > help.txt", &source_info, &params)
			.await
			.expect("run_string head help");
		assert_eq!(exit_code(&help), 0, "head --help should succeed");
		let help_text = std::fs::read_to_string(tmp.join("help.txt")).expect("help.txt");
		assert!(help_text.contains("first"), "help text not localized: {help_text:?}");

		let bad = session
			.shell
			.run_string("head --no-such-flag 2> err.txt", &source_info, &params)
			.await
			.expect("run_string head bad flag");
		assert_ne!(exit_code(&bad), 0, "invalid flag should be a usage error");
		assert!(
			!std::fs::read_to_string(tmp.join("err.txt"))
				.expect("err.txt")
				.is_empty()
		);
	}

	/// Smoke-test the read-only uutils filter/listing builtins end-to-end
	/// through the shell: piped stdin (sort/wc/tail), file reads + cwd
	/// resolution (grep/ls/find), and redirected stdout capture.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_filters_listing_find_grep() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-utils");
		std::fs::create_dir_all(tmp.join("sub")).expect("temp dirs");
		std::fs::write(tmp.join("data.txt"), "foo\nbar\nbaz\n").expect("data");
		std::fs::write(tmp.join("sub/nested.txt"), "deep\n").expect("nested");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// sort: reads piped stdin, parallel sort, writes sorted output.
		session
			.shell
			.run_string("printf 'c\\na\\nb\\n' | sort > sort.txt", &si, &params)
			.await
			.expect("sort");
		assert_eq!(read("sort.txt"), "a\nb\nc\n");
		// wc -l: line count from stdin.
		session
			.shell
			.run_string("printf 'x\\ny\\nz\\n' | wc -l > wc.txt", &si, &params)
			.await
			.expect("wc");
		assert_eq!(read("wc.txt").trim(), "3");
		// tail: last N lines from stdin.
		session
			.shell
			.run_string("printf '1\\n2\\n3\\n4\\n' | tail -2 > tail.txt", &si, &params)
			.await
			.expect("tail");
		assert_eq!(read("tail.txt"), "3\n4\n");
		// grep: matching lines from a cwd-resolved file (single file => no prefix).
		session
			.shell
			.run_string("grep ba data.txt > grep.txt", &si, &params)
			.await
			.expect("grep");
		assert_eq!(read("grep.txt"), "bar\nbaz\n");
		// ls: non-tty listing of the cwd.
		session
			.shell
			.run_string("ls > ls.txt", &si, &params)
			.await
			.expect("ls");
		let ls = read("ls.txt");
		assert!(ls.contains("data.txt") && ls.contains("sub"), "ls output: {ls:?}");
		// find: recursive name match. Paths must keep the `.` operand prefix
		// (GNU/BSD contract) instead of leaking the working-dir-resolved absolute
		// root the walk is physically rooted at.
		session
			.shell
			.run_string("find . -name '*.txt' > find.txt", &si, &params)
			.await
			.expect("find");
		let found = read("find.txt");
		assert!(!found.trim().is_empty(), "find produced no output");
		for line in found.lines() {
			assert!(
				line.starts_with("./"),
				"find path is not operand-relative: {line:?} (full: {found:?})"
			);
		}
		assert!(
			found.contains("./data.txt") && found.contains("./sub/nested.txt"),
			"find output: {found:?}"
		);
		// cat: concatenate a cwd-resolved file with -n line numbering.
		session
			.shell
			.run_string("cat -n data.txt > cat.txt", &si, &params)
			.await
			.expect("cat");
		assert_eq!(read("cat.txt"), "     1\tfoo\n     2\tbar\n     3\tbaz\n");
		// uniq: collapse adjacent duplicate lines from piped stdin.
		session
			.shell
			.run_string("printf 'a\\na\\nb\\nb\\nb\\nc\\n' | uniq > uniq.txt", &si, &params)
			.await
			.expect("uniq");
		assert_eq!(read("uniq.txt"), "a\nb\nc\n");
	}

	/// `rg` is not an alias for `grep`: it recurses by default, respects
	/// ripgrep's ignore/hidden/binary filters, and keeps `-h` as help.
	#[tokio::test(flavor = "multi_thread")]
	async fn rg_builtin_uses_ripgrep_defaults() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-rg-defaults");
		std::fs::create_dir_all(tmp.join("sub")).expect("sub dir");
		std::fs::create_dir_all(tmp.join(".git")).expect("git dir");
		std::fs::write(tmp.join("data.txt"), "alpha\nneedle\n").expect("data");
		std::fs::write(tmp.join("sub/nested.txt"), "needle\n").expect("nested");
		std::fs::write(tmp.join(".hidden.txt"), "needle\n").expect("hidden");
		std::fs::write(tmp.join("ignored.log"), "needle\n").expect("ignored");
		std::fs::write(tmp.join(".gitignore"), "ignored.log\n").expect("gitignore");
		std::fs::write(tmp.join("binary.bin"), b"needle\0hidden\n").expect("binary");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		let exec = session
			.shell
			.run_string("rg needle > rg.txt", &si, &params)
			.await
			.expect("rg");
		assert_eq!(exit_code(&exec), 0, "rg recursive search should match");
		let out = read("rg.txt");
		assert!(out.contains("data.txt:needle"), "rg missed visible file: {out:?}");
		assert!(
			out.contains("sub/nested.txt:needle") || out.contains("sub\\nested.txt:needle"),
			"rg missed nested file: {out:?}"
		);
		assert!(!out.contains(".hidden.txt"), "rg searched hidden file by default: {out:?}");
		assert!(!out.contains("ignored.log"), "rg ignored .gitignore by default: {out:?}");
		assert!(!out.contains("binary.bin"), "rg printed binary file by default: {out:?}");

		let single = session
			.shell
			.run_string("rg -nH needle data.txt > single.txt", &si, &params)
			.await
			.expect("rg single");
		assert_eq!(exit_code(&single), 0, "rg explicit file should match");
		assert_eq!(read("single.txt"), "data.txt:2:needle\n");

		// A named binary file IS searched, and what ripgrep prints for it is the
		// notice rather than the records: measured on ripgrep 15.1.0,
		// `rg needle binary.bin` on `needle\0hidden\n` prints
		// `binary file matches (found "\0" byte around offset 6)` and exits 0. The
		// match is found, so the status says so, and the records are replaced by the
		// sentence that says why they are not there.
		let explicit_binary = session
			.shell
			.run_string("rg needle binary.bin > explicit-binary.txt", &si, &params)
			.await
			.expect("rg explicit binary");
		assert_eq!(exit_code(&explicit_binary), 0, "explicit binary file should be searched");
		assert_eq!(
			read("explicit-binary.txt"),
			"binary file matches (found \"\\0\" byte around offset 6)\n"
		);

		let help = session
			.shell
			.run_string("rg -h > help.txt", &si, &params)
			.await
			.expect("rg help");
		assert_eq!(exit_code(&help), 0, "rg -h should be help, not no-filename");
		assert!(
			read("help.txt").contains("ripgrep recursively searches"),
			"help text should describe ripgrep"
		);
	}

	/// `fd` recurses from the shell working directory, respects hidden and
	/// ignore filters (including `.fdignore`), preserves explicit search-path
	/// prefixes, and renders help to stdout with a success status.
	#[tokio::test(flavor = "multi_thread")]
	async fn fd_builtin_uses_fd_defaults() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-fd-defaults");
		std::fs::create_dir_all(tmp.join("sub")).expect("sub dir");
		std::fs::create_dir_all(tmp.join(".git/info")).expect("git info dir");
		std::fs::write(tmp.join("needle.txt"), "visible\n").expect("visible");
		std::fs::write(tmp.join("sub/needle.rs"), "nested\n").expect("nested");
		std::fs::write(tmp.join(".hidden-needle.txt"), "hidden\n").expect("hidden");
		std::fs::write(tmp.join("ignored-needle.log"), "ignored\n").expect("ignored");
		std::fs::write(tmp.join("excluded-needle.vcs"), "excluded\n").expect("excluded");
		std::fs::write(tmp.join("fdignored-needle.tmp"), "fdignored\n").expect("fdignored");
		std::fs::write(tmp.join(".gitignore"), "ignored-needle.log\n").expect("gitignore");
		std::fs::write(tmp.join(".git/info/exclude"), "excluded-needle.vcs\n").expect("exclude");
		std::fs::write(tmp.join(".fdignore"), "fdignored-needle.tmp\n").expect("fdignore");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		let exec = session
			.shell
			.run_string("fd needle > fd.txt", &si, &params)
			.await
			.expect("fd");
		assert_eq!(exit_code(&exec), 0, "fd should match visible files");
		let out = read("fd.txt");
		assert!(out.contains("needle.txt"), "fd missed visible file: {out:?}");
		assert!(out.contains("sub/needle.rs"), "fd missed nested file: {out:?}");
		assert!(!out.contains(".hidden-needle.txt"), "fd searched hidden file: {out:?}");
		assert!(!out.contains("ignored-needle.log"), "fd ignored .gitignore: {out:?}");
		assert!(!out.contains("fdignored-needle.tmp"), "fd ignored .fdignore: {out:?}");
		assert!(!out.contains("excluded-needle.vcs"), "fd ignored .git/info/exclude: {out:?}");

		session
			.shell
			.run_string("fd -u needle > unrestricted.txt", &si, &params)
			.await
			.expect("fd -u");
		let unrestricted = read("unrestricted.txt");
		assert!(unrestricted.contains(".hidden-needle.txt"), "-u should include hidden files");
		assert!(unrestricted.contains("ignored-needle.log"), "-u should include gitignored files");
		assert!(unrestricted.contains("fdignored-needle.tmp"), "-u should include fdignored files");

		session
			.shell
			.run_string("fd --no-ignore-vcs needle > no-ignore-vcs.txt", &si, &params)
			.await
			.expect("fd --no-ignore-vcs");
		let no_ignore_vcs = read("no-ignore-vcs.txt");
		assert!(
			no_ignore_vcs.contains("ignored-needle.log"),
			"--no-ignore-vcs should include .gitignore matches"
		);
		assert!(
			no_ignore_vcs.contains("excluded-needle.vcs"),
			"--no-ignore-vcs should include .git/info/exclude matches"
		);
		assert!(
			!no_ignore_vcs.contains("fdignored-needle.tmp"),
			"--no-ignore-vcs must still respect .fdignore"
		);

		session
			.shell
			.run_string("fd --glob '*.rs' sub > glob.txt", &si, &params)
			.await
			.expect("fd glob");
		assert_eq!(read("glob.txt"), "sub/needle.rs\n");

		let no_match = session
			.shell
			.run_string("fd definitely-absent > no-match.txt", &si, &params)
			.await
			.expect("fd no match");
		assert_eq!(exit_code(&no_match), 0, "ordinary fd no-match should still succeed");
		assert_eq!(read("no-match.txt"), "");

		let quiet_miss = session
			.shell
			.run_string("fd -q definitely-absent > quiet-miss.txt", &si, &params)
			.await
			.expect("fd quiet miss");
		assert_eq!(exit_code(&quiet_miss), 1, "quiet fd no-match should fail");
		assert_eq!(read("quiet-miss.txt"), "");

		let quiet_hit = session
			.shell
			.run_string("fd -q needle > quiet-hit.txt", &si, &params)
			.await
			.expect("fd quiet hit");
		assert_eq!(exit_code(&quiet_hit), 0, "quiet fd match should succeed");
		assert_eq!(read("quiet-hit.txt"), "");

		let help = session
			.shell
			.run_string("fd --help > help.txt 2> help.err", &si, &params)
			.await
			.expect("fd help");
		assert_eq!(exit_code(&help), 0, "fd help should succeed");
		assert!(read("help.txt").contains("A program to find entries in your filesystem"));
		assert_eq!(read("help.err"), "");
	}

	/// Plain `rg PATTERN` uses the shell working directory when the host wired
	/// stdin to null, but a real pipeline remains stdin input. Pattern stdin
	/// (`-f -`) must not consume the implicit search path decision.
	#[tokio::test(flavor = "multi_thread")]
	async fn rg_builtin_defaults_to_cwd_unless_stdin_is_pipeline() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-rg-stdin");
		std::fs::write(tmp.join("data.txt"), "from-cwd\nfrom-pattern\n").expect("data");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		session
			.shell
			.run_string("rg from-cwd > cwd.txt", &si, &params)
			.await
			.expect("rg cwd");
		assert_eq!(read("cwd.txt"), "data.txt:from-cwd\n");

		session
			.shell
			.run_string("printf 'from-pipe\\n' | rg from-pipe > pipe.txt", &si, &params)
			.await
			.expect("rg pipe");
		assert_eq!(read("pipe.txt"), "from-pipe\n");

		session
			.shell
			.run_string("printf 'from-pattern\\n' | rg -f - > pattern.txt", &si, &params)
			.await
			.expect("rg pattern stdin");
		assert_eq!(read("pattern.txt"), "data.txt:from-pattern\n");

		session
			.shell
			.run_string("printf 'not-a-path\\n' | rg --files > files.txt", &si, &params)
			.await
			.expect("rg files");
		let files = read("files.txt");
		assert!(files.contains("data.txt"), "--files should list cwd files: {files:?}");
		assert!(!files.contains("not-a-path"), "--files must not read piped stdin: {files:?}");
	}

	/// `grep -q` must suppress all stdout and drive the exit status (0 on match,
	/// 1 otherwise) so shell conditionals work; `-x` must anchor whole lines.
	/// Mirrors busybox applet probing: `grep -qx "$applet" <(strings bin)`.
	#[tokio::test(flavor = "multi_thread")]
	async fn grep_quiet_and_line_regexp() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-grepq");
		std::fs::write(tmp.join("data.txt"), "foo\nbar\nbaz\n").expect("data");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// -q: no stdout even on a match.
		session
			.shell
			.run_string("grep -q ba data.txt > qout.txt", &si, &params)
			.await
			.expect("grep -q");
		assert_eq!(read("qout.txt"), "", "-q must not print matches");
		// -q exit code drives `&&` (match) and `||` (no match).
		session
			.shell
			.run_string("grep -q ba data.txt && echo HIT > hit.txt", &si, &params)
			.await
			.expect("grep -q hit");
		assert_eq!(read("hit.txt"), "HIT\n", "-q match must exit 0");
		session
			.shell
			.run_string("grep -q zzz data.txt || echo MISS > miss.txt", &si, &params)
			.await
			.expect("grep -q miss");
		assert_eq!(read("miss.txt"), "MISS\n", "-q no-match must exit 1");
		// -qx: whole-line match succeeds on an exact line ...
		session
			.shell
			.run_string("grep -qx bar data.txt && echo XHIT > xhit.txt", &si, &params)
			.await
			.expect("grep -qx hit");
		assert_eq!(read("xhit.txt"), "XHIT\n", "-x must match a whole line");
		// ... and fails on a substring that is not a whole line.
		session
			.shell
			.run_string("grep -qx ba data.txt || echo XMISS > xmiss.txt", &si, &params)
			.await
			.expect("grep -qx miss");
		assert_eq!(read("xmiss.txt"), "XMISS\n", "-x must reject a partial-line match");
	}

	/// The destructive uutils builtins (`rm`, `mv`) must operate on paths
	/// resolved against the shell working directory, not the host process cwd.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_rm_and_mv_operate_on_shell_cwd() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-rmmv");
		std::fs::create_dir_all(tmp.join("tree/inner")).expect("tree");
		std::fs::write(tmp.join("a.txt"), "hello").expect("a");
		std::fs::write(tmp.join("tree/inner/leaf.txt"), "x").expect("leaf");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");

		// mv: rename within the shell cwd.
		let mv = session
			.shell
			.run_string("mv a.txt b.txt", &si, &params)
			.await
			.expect("mv");
		assert_eq!(exit_code(&mv), 0, "mv should succeed");
		assert!(!tmp.join("a.txt").exists(), "source should be gone");
		assert_eq!(std::fs::read_to_string(tmp.join("b.txt")).unwrap(), "hello");

		// rm -rf: recursive removal resolved against the shell cwd.
		let rm = session
			.shell
			.run_string("rm -rf tree", &si, &params)
			.await
			.expect("rm");
		assert_eq!(exit_code(&rm), 0, "rm -rf should succeed");
		assert!(!tmp.join("tree").exists(), "tree should be removed");
		// and the host process cwd must be untouched.
		assert!(tmp.join("b.txt").exists());
	}

	/// Removing a nonexistent file must print exactly one diagnostic (like GNU
	/// rm) and exit non-zero — not a second, message-less `rm:` line. Regression
	/// guard: the in-process entry point used to re-print the status-only
	/// `Err(1)` returned after `remove()` had already reported each failure.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_rm_missing_file_prints_single_diagnostic() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-rm-missing");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");

		let rm = session
			.shell
			.run_string("rm nonexistent.txt 2> err.txt", &si, &params)
			.await
			.expect("rm");
		assert_ne!(exit_code(&rm), 0, "rm of a missing file must report failure");
		let err = std::fs::read_to_string(tmp.join("err.txt")).expect("err.txt");
		let lines: Vec<&str> = err.lines().collect();
		assert_eq!(lines.len(), 1, "rm should emit exactly one diagnostic line, got: {err:?}");
		assert!(lines[0].contains("nonexistent.txt"), "diagnostic should name the file: {err:?}");
	}

	/// The find display/match surface must use the operand-relative path while
	/// filesystem actions still target the real (resolved) path: `-path` and
	/// `-printf %p` see `./...`, while `-delete` removes the correct file.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_find_display_and_actions_split_paths() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-find-split");
		std::fs::create_dir_all(tmp.join("sub")).expect("dirs");
		std::fs::write(tmp.join("keep.log"), "k").expect("keep");
		std::fs::write(tmp.join("sub/drop.tmp"), "d").expect("drop");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// -path matches against the operand-relative path.
		session
			.shell
			.run_string("find . -path './sub/*' > p.txt", &si, &params)
			.await
			.expect("path");
		assert_eq!(read("p.txt"), "./sub/drop.tmp\n", "-path should match the operand-relative path");

		// -printf %p emits the operand-relative path.
		session
			.shell
			.run_string("find . -name keep.log -printf '%p\\n' > pf.txt", &si, &params)
			.await
			.expect("printf");
		assert_eq!(read("pf.txt"), "./keep.log\n", "-printf %p should be operand-relative");

		// -delete operates on the real (resolved) path, removing the right file.
		let del = session
			.shell
			.run_string("find . -name '*.tmp' -delete", &si, &params)
			.await
			.expect("delete");
		assert_eq!(exit_code(&del), 0, "find -delete should succeed");
		assert!(!tmp.join("sub/drop.tmp").exists(), "-delete should remove the matched file");
		assert!(tmp.join("keep.log").exists(), "-delete must not touch unmatched files");

		// -exec substitutes the operand-relative path and runs in the shell cwd,
		// so the relative `{}` resolves and the child's redirect lands in the cwd.
		session
			.shell
			.run_string(
				"find . -name keep.log -exec sh -c 'printf %s \"$1\" > ex.txt' sh {} ';'",
				&si,
				&params,
			)
			.await
			.expect("exec");
		assert_eq!(
			read("ex.txt"),
			"./keep.log",
			"-exec {{}} should be operand-relative and run in the shell cwd"
		);
	}

	/// The vendored `sed` builtin must stream pipeline stdin through scripts and
	/// perform `-i` in-place edits (with backup suffix) against the shell
	/// working directory rather than the host process cwd.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_sed_substitutes_streams_and_edits_in_place() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-sed");
		std::fs::write(tmp.join("conf.txt"), "x=1\n").expect("conf");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// Piped stdin through a quiet substitute-and-print script.
		session
			.shell
			.run_string("printf 'hello\\nworld\\n' | sed -n 's/hello/HI/p' > sed.txt", &si, &params)
			.await
			.expect("sed pipeline");
		assert_eq!(read("sed.txt"), "HI\n");
		// In-place edit of a cwd-relative operand, keeping the requested backup.
		session
			.shell
			.run_string("sed -i.bak 's/1/2/' conf.txt", &si, &params)
			.await
			.expect("sed -i");
		assert_eq!(read("conf.txt"), "x=2\n", "in-place edit must land in the shell cwd");
		assert_eq!(read("conf.txt.bak"), "x=1\n", "backup must keep the original");
	}

	/// MSYS and WSL drive aliases must address real files in embedded utilities,
	/// including sed's script, read, write and in-place operands.
	#[cfg(windows)]
	#[tokio::test(flavor = "multi_thread")]
	async fn windows_utility_operands_accept_msys_and_wsl_drive_aliases() {
		let scratch = veyyon_test_scratch::scratch_dir("shell-msys-operands");
		let tmp = scratch.join("café");
		std::fs::create_dir(&tmp).expect("unicode directory");
		std::fs::create_dir(tmp.join("listed")).expect("listed dir");
		std::fs::write(tmp.join("listed/visible.txt"), "value\n").expect("visible");
		std::fs::write(tmp.join("script.sed"), "s/value/changed/\n").expect("script");
		let native = tmp.to_string_lossy().replace('\\', "/");
		let drive = native.chars().next().expect("drive").to_ascii_lowercase();
		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session
			.shell
			.set_working_dir(tmp.to_str().expect("utf8"))
			.expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let mut failures = Vec::new();
		for prefix in [format!("/{drive}"), format!("/mnt/{drive}")] {
			let root = format!("{prefix}{}", &native[2..]);
			let cases = [
				(format!("cat '{root}/listed/visible.txt'"), "value\n"),
				(format!("ls '{root}/listed'"), "visible.txt\n"),
				(format!("sed -f '{root}/script.sed' '{root}/listed/visible.txt'"), "changed\n"),
				(format!("printf 'prefix\\n' | sed 'r {root}/listed/visible.txt'"), "prefix\nvalue\n"),
				(format!("printf 'written\\n' | sed -n 'w {root}/write.txt'"), ""),
				(
					format!("printf 'value\\n' | sed 's/value/changed/w {root}/sub-write.txt'"),
					"changed\n",
				),
			];
			for (command, expected) in cases {
				let result = session
					.shell
					.run_string(format!("{command} > output.txt"), &si, &params)
					.await
					.expect("utility command");
				let output = std::fs::read_to_string(tmp.join("output.txt")).unwrap_or_default();
				if exit_code(&result) != 0 || output != expected {
					failures.push(format!("{command}: exit {}, output {output:?}", exit_code(&result)));
				}
			}
			for (file, expected) in [("write.txt", "written\n"), ("sub-write.txt", "changed\n")] {
				let output = std::fs::read_to_string(tmp.join(file)).unwrap_or_default();
				if output != expected {
					failures.push(format!("{prefix} {file}: {output:?}"));
				}
			}
			std::fs::write(tmp.join("in-place.txt"), "value\n").expect("in-place input");
			let result = session
				.shell
				.run_string(
					format!("sed -i.bak 's/value/changed/' '{root}/in-place.txt'"),
					&si,
					&params,
				)
				.await
				.expect("in-place command");
			if exit_code(&result) != 0
				|| std::fs::read_to_string(tmp.join("in-place.txt")).unwrap_or_default() != "changed\n"
				|| std::fs::read_to_string(tmp.join("in-place.txt.bak")).unwrap_or_default()
					!= "value\n"
			{
				failures.push(format!("{prefix} in-place edit or backup failed"));
			}
		}
		assert!(failures.is_empty(), "{}", failures.join("\n"));
	}

	/// The `xargs` builtin spawns real child processes, but their stdout must
	/// flow back into the shell pipeline (ctx streams, not the host fds), items
	/// must batch per `-n`, and a failing invocation must surface GNU's 123.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_xargs_children_feed_pipeline_and_report_failure() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-xargs");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// Default echo action: child stdout is captured into the redirect.
		session
			.shell
			.run_string("printf 'a b c\\n' | xargs > xargs.txt", &si, &params)
			.await
			.expect("xargs default");
		assert_eq!(read("xargs.txt"), "a b c\n");
		// -n batching, with child output feeding a downstream builtin stage.
		session
			.shell
			.run_string(
				"printf '1\\n2\\n3\\n4\\n' | xargs -n2 echo | wc -l > batches.txt",
				&si,
				&params,
			)
			.await
			.expect("xargs -n2");
		assert_eq!(read("batches.txt").trim(), "2");
		// A child exiting 1-125 makes xargs exit 123 (GNU contract).
		session
			.shell
			.run_string("printf 'x\\n' | xargs false; printf %s $? > code.txt", &si, &params)
			.await
			.expect("xargs false");
		assert_eq!(read("code.txt"), "123");
	}

	/// The `jq` builtin must evaluate filters over piped JSON, resolve file
	/// operands against the shell working directory, and propagate `-e`'s
	/// null/false exit status through the shell.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_jq_filters_json_and_propagates_exit_status() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-jq");
		std::fs::write(tmp.join("in.json"), "{\"name\":\"pi\"}\n").expect("in.json");
		let tmp_str = tmp.to_str().expect("utf8");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("cwd");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let si = SourceInfo::from("veyyon-natives:test");
		let read = |name: &str| std::fs::read_to_string(tmp.join(name)).unwrap_or_default();

		// Compact filter over piped stdin.
		session
			.shell
			.run_string("printf '{\"a\":{\"b\":2}}' | jq -c .a > jq.txt", &si, &params)
			.await
			.expect("jq pipeline");
		assert_eq!(read("jq.txt"), "{\"b\":2}\n");
		// Raw output from a cwd-relative file operand.
		session
			.shell
			.run_string("jq -r .name in.json > name.txt", &si, &params)
			.await
			.expect("jq file");
		assert_eq!(read("name.txt"), "pi\n");
		// -e maps a null result to exit status 1.
		session
			.shell
			.run_string("printf 'null' | jq -e . > /dev/null; printf %s $? > code.txt", &si, &params)
			.await
			.expect("jq -e");
		assert_eq!(read("code.txt"), "1");
	}

	/// `command -v`/`-V` must iterate over every operand like bash/zsh, printing
	/// one line per name that resolves and skipping the misses, rather than
	/// honoring only the first operand. Regression test for silently dropped
	/// operands in `command -v a b c` (issue #10544).
	#[tokio::test(flavor = "multi_thread")]
	async fn command_v_iterates_all_operands() {
		let tmp = veyyon_test_scratch::scratch_dir("shell-command-v");
		let tmp_str = tmp.to_str().expect("utf8 temp path");

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");
		session.shell.set_working_dir(tmp_str).expect("set cwd");

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));

		let source_info = SourceInfo::from("veyyon-natives:test");

		// Three always-registered builtins plus a name that never resolves. bash
		// prints one line per resolved builtin and skips the miss, exiting 0.
		let exec = session
			.shell
			.run_string("command -v true false pwd nope-xyz-10544 > out.txt", &source_info, &params)
			.await
			.expect("run_string");
		assert_eq!(exit_code(&exec), 0, "command -v exit code with a resolvable name");

		let out = std::fs::read_to_string(tmp.join("out.txt")).expect("out.txt");
		let lines: Vec<&str> = out.lines().collect();
		assert_eq!(
			lines,
			vec!["true", "false", "pwd"],
			"command -v must print one line per resolved operand and skip misses: {out:?}"
		);

		// When no operand resolves, the exit status is a general error.
		let exec = session
			.shell
			.run_string("command -v nope-a-10544 nope-b-10544", &source_info, &params)
			.await
			.expect("run_string");
		assert_eq!(exit_code(&exec), 1, "command -v exit code when nothing resolves");
	}

	/// A stdin-reading builtin blocked on an open pipe must honor abort/timeout:
	/// the context's cancel flag makes the read return EOF so the utility
	/// unwinds promptly and the command reports interrupted (130) — it must not
	/// hang or leak a detached thread that keeps the fds alive.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_head_stdin_read_is_cancellable() {
		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");

		// Hold the pipe's write end open with no data so `head` blocks reading.
		let (reader, _writer) = pipe_to_files("cancel").expect("pipe");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, OpenFile::from(reader));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null"));
		let token = CancellationToken::new();
		params.set_cancel_token(token.clone());
		let si = SourceInfo::from("veyyon-natives:test");

		let canceller = tokio::spawn(async move {
			time::sleep(Duration::from_millis(150)).await;
			token.cancel();
		});
		let result = time::timeout(
			Duration::from_secs(5),
			session.shell.run_string("head -n 1000000", &si, &params),
		)
		.await;
		let _ = canceller.await;

		let exec = result
			.expect("head must return promptly after cancel, not hang on the open pipe")
			.expect("run_string");
		// Core contract: prompt return (the 5s timeout did NOT fire) proves the
		// read unblocked and the blocking task unwound cleanly — no hang, no
		// detached thread. The interrupted command reports a non-zero status;
		// `run_uutil` yields 130 but brush's run_string maps the cancelled
		// program to its own non-zero code, so we assert the stable contract.
		assert_ne!(
			exit_code(&exec),
			0,
			"cancelled stdin read should report a non-zero (interrupted) status"
		);
	}

	/// The disable env vars must actually gate registration: the global switch
	/// drops the whole set, and the per-utility destructive switches drop only
	/// the risky shadows.
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_builtins_respect_disable_env() {
		let session_with = |pairs: &[(&str, &str)]| {
			let map: std::collections::HashMap<String, String> = pairs
				.iter()
				.map(|(k, v)| ((*k).to_string(), (*v).to_string()))
				.collect();
			ShellConfig { session_env: Some(map), snapshot_path: None, minimizer: None }
		};

		let mut default = create_session(&ShellConfig {
			session_env:   None,
			snapshot_path: None,
			minimizer:     None,
		})
		.await
		.expect("create_session");
		assert!(default.shell.builtin_mut("head").is_some(), "head registered by default");
		assert!(default.shell.builtin_mut("rg").is_some(), "rg registered by default");
		assert!(default.shell.builtin_mut("rm").is_some(), "rm registered by default");
		assert!(default.shell.builtin_mut("mv").is_some(), "mv registered by default");

		let mut all_off = create_session(&session_with(&[("VEYYON_DISABLE_UUTILS_BUILTINS", "1")]))
			.await
			.expect("create_session");
		assert!(all_off.shell.builtin_mut("head").is_none(), "kill-switch drops head");
		assert!(all_off.shell.builtin_mut("rg").is_none(), "kill-switch drops rg");
		assert!(all_off.shell.builtin_mut("rm").is_none(), "kill-switch drops rm");

		let mut rm_off = create_session(&session_with(&[("VEYYON_DISABLE_RM_BUILTIN", "1")]))
			.await
			.expect("create_session");
		assert!(rm_off.shell.builtin_mut("rm").is_none(), "rm disabled individually");
		assert!(rm_off.shell.builtin_mut("mv").is_some(), "mv stays enabled");
		assert!(rm_off.shell.builtin_mut("head").is_some(), "head stays enabled");
	}

	/// Truth-table coverage for `brush_core::commands::child_session_action`.
	///
	/// Lives in `veyyon-natives` because the brush-core crate is excluded from
	/// the workspace (vendored upstream) and cannot be tested standalone — its
	/// tokio dependency only resolves the `net` feature via feature-unification
	/// with other workspace members.
	mod child_session_action {
		use brush_core::commands::{ChildSessionAction, child_session_action};

		/// Interactive brush, leading its own pgroup, terminal stdin: foreground.
		#[test]
		fn interactive_with_terminal_stdin_takes_foreground() {
			assert_eq!(child_session_action(true, true, false), ChildSessionAction::TakeForeground,);
			// Terminal foregrounding wins even when this is the first stage of a
			// pipeline; no detach is attempted.
			assert_eq!(child_session_action(true, true, true), ChildSessionAction::TakeForeground,);
		}

		/// Brush leading a new pgroup with non-terminal stdin always detaches —
		/// including the first stage of a pipeline. `setsid()` keeps the child
		/// off the host's controlling tty; the spawn path skips
		/// `process_group(...)` for detached children, so later stages no longer
		/// try to `setpgid`-join a leader that has moved sessions (the historical
		/// EPERM hazard).
		#[test]
		fn non_terminal_stdin_detaches_regardless_of_pipeline() {
			assert_eq!(child_session_action(true, false, false), ChildSessionAction::DetachSession,);
			assert_eq!(child_session_action(true, false, true), ChildSessionAction::DetachSession,);
		}

		/// Non-interactive brush, terminal stdin, no pipeline: nothing to do.
		#[test]
		fn non_interactive_with_terminal_stdin_does_nothing() {
			assert_eq!(child_session_action(false, true, false), ChildSessionAction::None,);
		}

		/// Non-interactive brush, terminal stdin, joining a pipeline pgroup:
		/// nothing to do (parent already wired pgroup membership).
		#[test]
		fn non_interactive_terminal_stdin_in_pipeline_does_nothing() {
			assert_eq!(child_session_action(false, true, true), ChildSessionAction::None,);
		}

		/// **Embedded host bug fix.** Non-interactive brush, non-terminal stdin,
		/// no pipeline pgroup: detach so the child cannot SIGTTIN/SIGTTOU the
		/// host. This is the case that regressed before this fix and is the
		/// motivating bug for PR #895.
		#[test]
		fn embedded_host_with_non_terminal_stdin_detaches() {
			assert_eq!(child_session_action(false, false, false), ChildSessionAction::DetachSession,);
		}

		/// **Pipeline tty-safety.** Non-interactive brush, non-terminal stdin
		/// (pipe), and a multi-command pipeline: detach. An interactive child in
		/// a pipeline (`zsh -i ... | awk`) would otherwise open `/dev/tty`,
		/// `tcsetpgrp` itself to the foreground, and leave the host stopped on
		/// its next tty read (`suspended (tty input)`). Each stage gets its own
		/// session instead; the embedded host cancels via the descendant tree,
		/// not a shared pgroup, and pipes are session-independent.
		#[test]
		fn pipeline_stage_with_non_terminal_stdin_detaches() {
			assert_eq!(child_session_action(false, false, true), ChildSessionAction::DetachSession,);
		}
	}

	fn shell_test_lock() -> &'static TokioMutex<()> {
		static LOCK: std::sync::OnceLock<TokioMutex<()>> = std::sync::OnceLock::new();
		LOCK.get_or_init(|| TokioMutex::new(()))
	}

	async fn run_command_capture(
		command: &str,
		cwd: Option<&std::path::Path>,
		minimizer: Option<minimizer::MinimizerOptions>,
		cancel_token: CancelToken,
	) -> (ShellExecuteResult, String) {
		let _guard = shell_test_lock().lock().await;
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions {
			command: command.to_string(),
			cwd: cwd.map(|path| path.to_string_lossy().into_owned()),
			minimizer,
			..Default::default()
		};
		let result = execute_shell(options, Some(tx), cancel_token)
			.await
			.expect("execute_shell");
		let mut output = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			output.push_str(&chunk);
		}
		(result, output)
	}

	#[cfg(unix)]
	fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
		let mut path = std::env::temp_dir();
		let nonce = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.expect("system time")
			.as_nanos();
		path.push(format!("veyyon-shell-{prefix}-{}-{nonce}", std::process::id()));
		std::fs::create_dir_all(&path).expect("create temp dir");
		path
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn uutils_diff_reads_process_substitution_fds() {
		let (result, output) = time::timeout(
			Duration::from_secs(5),
			run_command_capture("diff <(echo a) <(echo b)", None, None, CancelToken::default()),
		)
		.await
		.expect("process substitution should not hang");

		assert_eq!(result.exit_code, Some(1));
		assert!(output.contains("-a\n+b\n"), "diff output missing changed lines: {output:?}");
	}

	/// Builtins share the host process, so a descriptor path must reach the
	/// command's descriptors rather than the host's: the host's fd 0 is its
	/// terminal (`cat /dev/stdin` once blocked on the TUI's keystrokes for
	/// good) and its fd 2 is not the capture pipe. Covers a utility operand,
	/// a redirect, a utility output file, and `source`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn descriptor_paths_reach_the_commands_descriptors() {
		// The first command is the shape that hung the TUI.
		let command = "for f in $(cat /dev/stdin <<'EOF'\na\nb\nEOF\n); do echo \"$f\"; done\necho \
		               to-stderr > /dev/stderr\necho via-tee | tee /dev/stderr > /dev/null\nsource \
		               /dev/stdin <<< 'echo sourced'";
		let (result, output) = time::timeout(
			Duration::from_secs(5),
			run_command_capture(command, None, None, CancelToken::default()),
		)
		.await
		.expect("descriptor paths must not read the host terminal");

		assert_eq!(result.exit_code, Some(0), "output: {output:?}");
		assert_eq!(output, "a\nb\nto-stderr\nvia-tee\nsourced\n");
	}

	/// A descriptor the shell does not have fails like a closed one, instead
	/// of reaching whatever the host process holds at that number.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn descriptor_paths_never_reach_host_only_descriptors() {
		use std::os::fd::AsRawFd as _;

		let dir = unique_temp_dir("host-fd");
		let host_path = dir.join("host-only.txt");
		std::fs::write(&host_path, "host-only\n").expect("write host file");
		let host_file = std::fs::File::open(&host_path).expect("open host file");
		let fd = host_file.as_raw_fd();
		let command =
			format!("cat /dev/fd/{fd}; echo \"rc=$?\"; cat < /proc/self/fd/{fd}; echo \"rc=$?\"");

		let (_, output) = time::timeout(
			Duration::from_secs(5),
			run_command_capture(&command, None, None, CancelToken::default()),
		)
		.await
		.expect("closed descriptor paths should fail fast");
		drop(host_file);
		let _ = std::fs::remove_dir_all(&dir);

		assert!(!output.contains("host-only"), "read a host-only descriptor: {output:?}");
		assert_eq!(output.matches("rc=1").count(), 2, "both opens should fail: {output:?}");
	}
	#[cfg(unix)]
	fn printf_minimizer(
		settings_path: &std::path::Path,
		max_capture_bytes: Option<u32>,
	) -> minimizer::MinimizerOptions {
		std::fs::write(
			settings_path,
			r#"
schema_version = 1

[filters.printf]
match_command = "^printf$"
replace = [{ pattern = "hello", replacement = "HI" }]
"#,
		)
		.expect("write settings");
		minimizer::MinimizerOptions {
			enabled: Some(true),
			settings_path: Some(settings_path.to_string_lossy().into_owned()),
			max_capture_bytes,
			..Default::default()
		}
	}

	/// `live_background_job_count` reports 0 when the session has no live
	/// external background jobs and 1 while one is running. The host relies on
	/// this to retain a per-call shell whose `&`/`nohup` child is still alive
	/// instead of dropping it (which would SIGKILL the child via kill-on-drop).
	/// Path-qualified `/bin/sleep` is used so it spawns a real external process
	/// (the bare `sleep` builtin runs in-process and is intentionally not
	/// counted).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn live_background_job_count_tracks_external_background_jobs() {
		let _guard = shell_test_lock().lock().await;
		let shell = Shell::new(None);

		// No session core materialized yet.
		assert_eq!(shell.live_background_job_count().await, 0);

		// A foreground-only command leaves nothing in the background.
		shell
			.run(
				ShellRunOptions { command: "true".into(), ..Default::default() },
				None,
				CancelToken::default(),
			)
			.await
			.expect("run true");
		assert_eq!(shell.live_background_job_count().await, 0);

		// An external background process is tracked while it runs.
		shell
			.run(
				ShellRunOptions { command: "/bin/sleep 30 &".into(), ..Default::default() },
				None,
				CancelToken::default(),
			)
			.await
			.expect("run sleep");
		assert_eq!(shell.live_background_job_count().await, 1);

		// Dropping the shell at scope end reaps the child via kill-on-drop.
		shell.abort().await;
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_false_and_printf_skips_second_and_returns_nonzero() {
		let root = unique_temp_dir("false-and");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"false && printf skipped",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(1));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
		assert_eq!(output, "");
		// `false && printf` short-circuits: nothing is rewritten, so a no-op chain
		// must surface no minimizer telemetry (None).
		assert!(result.minimized.is_none(), "chain noop must not surface telemetry");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_false_semicolon_printf_continues_and_returns_last_code() {
		let root = unique_temp_dir("false-semi");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"false ; printf 'hello\n'",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		let minimized = result.minimized.expect("minimized result");
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output, "hello\n");
		assert_eq!(minimized.filter, "chain");
		assert_eq!(minimized.original_text, "hello\n");
		assert_eq!(minimized.text, "HI\n");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_cd_tmp_and_pwd_persists_state_across_segments() {
		let root = unique_temp_dir("cwd");
		let tmp_dir = root.join("tmp");
		std::fs::create_dir_all(&tmp_dir).expect("create nested tmp dir");
		let settings_path = root.join("minimizer.toml");
		std::fs::write(
			&settings_path,
			r#"
schema_version = 1

[filters.pwd]
match_command = "^pwd$"
replace = [{ pattern = "^.+$", replacement = "PWD" }]
"#,
		)
		.expect("write settings");
		let minimizer = minimizer::MinimizerOptions {
			enabled: Some(true),
			settings_path: Some(settings_path.to_string_lossy().into_owned()),
			..Default::default()
		};

		let expected = format!("{}\n", tmp_dir.display());
		let (result, output) =
			run_command_capture("cd tmp && pwd", Some(&root), Some(minimizer), CancelToken::default())
				.await;
		let _ = std::fs::remove_dir_all(&root);
		let minimized = result.minimized.expect("minimized result");
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output, expected);
		assert_eq!(minimized.filter, "chain");
		assert_eq!(minimized.text, "PWD\n");
		assert_eq!(minimized.original_text, expected);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn whole_command_exceeding_capture_cap_streams_raw_without_minimized() {
		let root = unique_temp_dir("whole-cap");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), Some(1024));
		let (result, output) =
			run_command_capture("printf '%1200s' x", None, Some(minimizer), CancelToken::default())
				.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output.len(), 1200);
		assert!(output.ends_with('x'));
		// Output exceeded the capture cap: streamed raw and never buffered, so
		// nothing was minimized. `minimized` must be absent (not a `too-large`
		// result with empty `text`, which would mislead presence-keyed consumers).
		assert!(result.minimized.is_none());
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_printf_chain_preserves_raw_original_text() {
		let root = unique_temp_dir("minimizer");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"printf 'hello\n' ; printf 'world\n'",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		let minimized = result.minimized.expect("minimized result");
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output, "hello\nworld\n");
		assert_eq!(minimized.filter, "chain");
		assert_eq!(minimized.original_text, "hello\nworld\n");
		assert_eq!(minimized.text, "HI\nworld\n");
		assert_eq!(minimized.input_bytes, 12);
		assert_eq!(minimized.output_bytes, 9);
	}

	/// Regression: a quoted here-doc followed by another command must execute
	/// instead of failing with "unterminated here document". The minimizer's
	/// segmented runner used to rebuild each segment via the brush AST Display
	/// impl, which re-emitted the `<<'PY'` close tag as the quoted `'PY'` — an
	/// invalid delimiter that left the body unterminated. Here-doc-bearing
	/// commands now bail out of segmentation and run whole via the single path.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn quoted_heredoc_in_chain_runs_via_single_path() {
		let root = unique_temp_dir("heredoc-chain");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"/bin/cat <<'PY'\nhello $USER\nPY\nprintf 'after\\n'",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(0));
		// Quoted delimiter keeps the body literal ($USER unexpanded) and the
		// trailing command still runs in order.
		assert_eq!(output, "hello $USER\nafter\n");
		assert!(!output.contains("unterminated"));
	}

	/// Regression: a `&&` / `;` chain whose later pipeline stage is a compound
	/// command (`while … done`) must execute instead of failing with
	/// "veyyon-natives:command: syntax error at end of input". The segmented
	/// chain runner rebuilt each segment via the brush AST `Display` impl, but
	/// only validated the *first* pipeline stage — so a compound later stage
	/// was reconstructed without its terminator and re-run as invalid shell.
	/// Such a command now bails out of segmentation and runs whole via the
	/// single path.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn compound_stage_in_chain_runs_via_single_path() {
		let root = unique_temp_dir("compound-chain");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"printf 'start\\n' && seq 5 | while read n; do echo \"n=$n\"; done | head -2",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output, "start\nn=1\nn=2\n");
		assert!(!output.contains("syntax error"));
		// Ran whole (unsegmented), so nothing was minimized.
		assert!(result.minimized.is_none());
	}

	/// A segment that carries a file redirect is still segmented, and the brush
	/// `Display` reconstruction the runner executes must round-trip through
	/// brush's own parser **without losing the redirect**. `echo hidden
	/// >/dev/null` suppresses its own stdout: if the reconstruction dropped the
	/// redirect, `hidden` would leak into the captured output. Proves the
	/// reconstruction path is semantically sound for the redirect-bearing
	/// shapes the per-stage whitelist accepts (not just syntactically
	/// parseable).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_chain_with_redirect_executes_correctly() {
		let root = unique_temp_dir("redirect-chain");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"echo hidden >/dev/null && printf 'hello\\n'",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(0));
		// The redirect survived reconstruction: segment 1's stdout went to
		// /dev/null, so only segment 2's output is captured.
		assert!(!output.contains("hidden"), "redirect must suppress segment-1 stdout");
		assert_eq!(output, "hello\n");
		let minimized = result
			.minimized
			.expect("redirect chain should be minimized");
		assert_eq!(minimized.original_text, "hello\n");
		assert_eq!(minimized.text, "HI\n");
		assert!(!output.contains("syntax error"));
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_chain_exceeding_aggregate_capture_cap_stays_raw() {
		let root = unique_temp_dir("aggregate-cap");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), Some(1024));
		let (result, output) = run_command_capture(
			"printf '%600s' x ; printf '%600s' y",
			None,
			Some(minimizer),
			CancelToken::default(),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output.len(), 1200);
		assert!(output.ends_with('y'));
		// Aggregate cap exceeded: the chain streamed its output raw and was not
		// minimized, so `minimized` is absent (not an empty-text `too-large`).
		assert!(result.minimized.is_none());
	}

	#[cfg(windows)]
	#[tokio::test(flavor = "multi_thread")]
	async fn timeout_kills_sleeping_child_and_preserves_host() {
		let host_pid = std::process::id();
		let (result, output) = run_command_capture(
			"powershell.exe -NoProfile -Command 'Write-Output $PID; Start-Sleep -Seconds 60'",
			None,
			None,
			CancelToken::new(Some(2000)),
		)
		.await;
		assert!(result.timed_out);
		let child_pid: i32 = output.trim().parse().unwrap();
		assert_ne!(child_pid as u32, host_pid);
		if let Some(child) = process::Process::from_pid(child_pid) {
			assert!(
				child
					.wait_for_exit(Some(Duration::from_secs(5)), CancelToken::default())
					.await
					.unwrap()
			);
		}
		assert_eq!(std::process::id(), host_pid);
	}

	// WHY: A snapshot taken at timeout cannot find a grandchild through an
	// intermediate process that already exited. Use real Windows processes
	// and pin the surviving handles before the deadline. This does not exercise
	// processes launched outside the command's Windows job.
	#[cfg(windows)]
	#[tokio::test(flavor = "multi_thread")]
	async fn windows_timeout_stops_tree_after_intermediate_exits() {
		let _guard = shell_test_lock().lock().await;
		let dir = veyyon_test_scratch::scratch_dir("shell-timeout-tree");
		let pids = dir.path().join("leaf.pid");
		let middle = "$info = [Diagnostics.ProcessStartInfo]::new('powershell.exe', '-NoProfile \
		              -NonInteractive -Command Start-Sleep -Seconds 30'); $info.UseShellExecute = \
		              $false; $info.CreateNoWindow = $true; $leaf = \
		              [Diagnostics.Process]::Start($info); Set-Content -LiteralPath \
		              $env:VEYYON_TEST_LEAF_PID -Value $leaf.Id";
		let options = ShellExecuteOptions {
			command: "powershell.exe -NoProfile -NonInteractive -Command '$ErrorActionPreference = \
			          \"Stop\"; & powershell.exe -NoProfile -NonInteractive -Command \
			          $env:VEYYON_TEST_MIDDLE; Write-Output \"$PID $(Get-Content -LiteralPath \
			          $env:VEYYON_TEST_LEAF_PID)\"; Start-Sleep -Seconds 30'"
				.to_owned(),
			env: Some(HashMap::from([
				("VEYYON_TEST_MIDDLE".to_owned(), middle.to_owned()),
				("VEYYON_TEST_LEAF_PID".to_owned(), pids.to_string_lossy().into_owned()),
			])),
			..Default::default()
		};
		let (sender, receiver) = flume::unbounded();
		let mut run =
			std::pin::pin!(execute_shell(options, Some(sender), CancelToken::new(Some(8000))));
		let ((root, leaf), output) = time::timeout(Duration::from_secs(12), async {
			tokio::join!(
				async {
					let mut text = String::new();
					while !text.contains('\n') {
						text.push_str(
							&receiver
								.recv_async()
								.await
								.expect("process fixture emitted no PIDs"),
						);
					}
					let mut pids = text.split_whitespace().map(|pid| pid.parse().unwrap());
					let root = process::Process::from_pid(pids.next().unwrap())
						.expect("root alive before timeout");
					let leaf = process::Process::from_pid(pids.next().unwrap())
						.expect("leaf alive before timeout");
					(root, leaf)
				},
				&mut run
			)
		})
		.await
		.expect("shell timeout must return within its bound");
		let leaf_exited = leaf
			.wait_for_exit(Some(Duration::from_secs(1)), CancelToken::default())
			.await
			.unwrap();
		if !leaf_exited {
			// Red control must not leave the fixture running.
			let _ = leaf.kill_tree(None);
		}
		let output = output.expect("timeout must return shell metadata");
		assert!(output.timed_out);
		assert!(!output.cancelled);
		assert_eq!(output.exit_code, None);
		assert_ne!(root.pid() as u32, std::process::id());
		assert_eq!(root.status(), process::ProcessStatus::Exited);
		assert!(leaf_exited, "the grandchild survived the shell timeout");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_timeout_in_first_segment_prevents_later_segments() {
		let root = unique_temp_dir("timeout");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let (result, output) = run_command_capture(
			"sleep 1 && printf later",
			None,
			Some(minimizer),
			CancelToken::new(Some(10)),
		)
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert!(result.exit_code.is_none());
		assert!(!result.cancelled);
		assert!(result.timed_out);
		assert!(result.minimized.is_none());
		assert!(!output.contains("later"));
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn segmented_cancel_in_first_segment_prevents_later_segments() {
		let root = unique_temp_dir("cancel");
		let minimizer = printf_minimizer(&root.join("minimizer.toml"), None);
		let mut cancel_token = CancelToken::default();
		let abort_token = cancel_token.emplace_abort_token();
		let cancel_task = tokio::spawn(async move {
			time::sleep(Duration::from_millis(10)).await;
			abort_token.abort(AbortReason::Signal);
		});
		let (result, output) =
			run_command_capture("sleep 1 && printf later", None, Some(minimizer), cancel_token).await;
		let _ = cancel_task.await;
		let _ = std::fs::remove_dir_all(&root);
		assert!(result.exit_code.is_none());
		assert!(result.cancelled);
		assert!(!result.timed_out);
		assert!(result.minimized.is_none());
		assert!(!output.contains("later"));
	}
	/// End-to-end verification that brush, when embedded as a non-interactive
	/// library (`interactive: false`, exactly what `create_session` produces),
	/// spawns external commands in a **separate session** from the host.
	///
	/// The truth-table tests in `child_session_action` cover the decision in
	/// isolation. This test covers the wiring: it boots a real `BrushShell`,
	/// runs a child that prints its PID then sleeps, and asks the kernel for
	/// that PID's session via `getsid(2)` while the child is still alive.
	/// Pre-fix (`new_pg=false` skipped `detach_session`), the child inherited
	/// the host's session, so `getsid(child_pid) == getsid(0)`. Post-fix,
	/// `setsid` ran and the child is its own session leader
	/// (`getsid(child_pid) == child_pid`).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn embedded_external_command_runs_in_its_own_session() {
		use std::io::Read as _;

		// SAFETY: `getsid(0)` only queries the current process session; the return
		// value is checked. Inside a PID namespace (the containerized CI runner)
		// the host's session leader can live outside the namespace, so `getsid(0)`
		// legitimately reports 0 — only -1 is a real failure. The child-session
		// invariants below (own session, distinct from host) stay meaningful.
		let host_sid = unsafe { libc::getsid(0) };
		assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());

		// Build the same kind of session veyyon-natives uses in production.
		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");

		// Output pipe shared between the brush child and a concurrent reader. The
		// reader runs on a blocking thread because `os_pipe` reads are blocking.
		let (mut reader, writer) = pipe_to_files("e2e").expect("pipe");
		let stdout_file = OpenFile::from(writer.try_clone().expect("clone"));
		let stderr_file = OpenFile::from(writer);

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null stdin"));
		params.set_fd(OpenFiles::STDOUT_FD, stdout_file);
		params.set_fd(OpenFiles::STDERR_FD, stderr_file);

		// (pid_tx, pid_rx) — reader task signals the test as soon as it has the PID.
		let (pid_tx, pid_rx) = tokio::sync::oneshot::channel::<i32>();
		let reader_handle = tokio::task::spawn_blocking(move || {
			let mut buf = Vec::new();
			// Read just enough to capture the PID line. The child sleeps after
			// printing so the pipe will not back-pressure.
			let mut chunk = [0u8; 64];
			let mut pid_tx = Some(pid_tx);
			while let Ok(n) = reader.read(&mut chunk)
				&& n > 0
			{
				buf.extend_from_slice(&chunk[..n]);
				if pid_tx.is_some()
					&& let Some(line_end) = buf.iter().position(|&byte| byte == b'\n')
					&& let Ok(line) = std::str::from_utf8(&buf[..line_end])
					&& let Ok(pid) = line.trim().parse::<i32>()
				{
					let _ = pid_tx
						.take()
						.expect("pid sender should be present")
						.send(pid);
				}
			}
			buf
		});

		// Run brush in the background so we can call `getsid(child_pid)` while
		// the child is still alive.
		let shell_handle = tokio::spawn(async move {
			let source_info = SourceInfo::from("veyyon-natives:test");
			// `printf '%d\n' "$$"` then `sleep 0.5`. Long enough for our `getsid`.
			let exec = session
				.shell
				.run_string("/bin/sh -c 'printf \"%d\\n\" \"$$\"; sleep 0.5'", &source_info, &params)
				.await
				.expect("run_string");
			drop(params);
			(session, exec)
		});

		let child_pid = time::timeout(Duration::from_secs(5), pid_rx)
			.await
			.expect("timed out waiting for child PID")
			.expect("reader closed pid channel without sending");
		assert!(child_pid > 0, "got non-positive child pid: {child_pid}");

		// Snapshot the child's session ID immediately, while the child is still
		// in `sleep`. POSIX guarantees `getsid` against a live PID returns the
		// session of that process.
		// SAFETY: `child_pid` is a positive PID from the child; errors are reported via
		// the checked return value.
		let child_sid = unsafe { libc::getsid(child_pid) };
		assert!(
			child_sid > 0,
			"getsid({child_pid}) failed: {} (child may have already exited)",
			std::io::Error::last_os_error(),
		);

		// Drain the brush task and the pipe reader.
		let (_session, exec) = time::timeout(Duration::from_secs(5), shell_handle)
			.await
			.expect("shell timed out")
			.expect("shell task panicked");
		assert!(
			matches!(exec.exit_code, ExecutionExitCode::Success),
			"unexpected exit: {}",
			exit_code(&exec),
		);
		let _ = time::timeout(Duration::from_secs(2), reader_handle).await;

		assert_ne!(
			child_sid, host_sid,
			"child PID {child_pid} inherited host session {host_sid}; setsid() did not run — the \
			 embedded-host bug is back",
		);
		assert_eq!(
			child_sid, child_pid,
			"child PID {child_pid} should be its own session leader after setsid",
		);
	}

	/// Cancelling one `Shell::run` must only signal processes spawned by that
	/// run. Run B starts first so its old host-descendant baseline would not
	/// include run A's later-spawned child; pre-fix, cancelling B classified A's
	/// child as "new" and SIGTERM'd it, so run A returned 143 instead of 0.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn cancelling_one_run_spares_a_concurrent_runs_child() {
		let _guard = shell_test_lock().lock().await;

		let shell_b = Shell::new(None);
		let (tx_b, rx_b) = flume::unbounded::<String>();
		let mut ct_b = CancelToken::default();
		let abort_b = ct_b.emplace_abort_token();
		let handle_b = tokio::spawn(async move {
			shell_b
				.run(
					ShellRunOptions {
						command: "/bin/sh -c 'printf \"ready\\n\"; sleep 30'".into(),
						..Default::default()
					},
					Some(tx_b),
					ct_b,
				)
				.await
		});

		let mut b_output = String::new();
		let b_ready = time::timeout(Duration::from_secs(5), async {
			loop {
				let chunk = rx_b
					.recv_async()
					.await
					.expect("run B ended before printing readiness");
				b_output.push_str(&chunk);
				if let Some(line_end) = b_output.find('\n') {
					return b_output[..line_end].to_string();
				}
			}
		})
		.await
		.expect("timed out waiting for run B readiness");
		assert_eq!(b_ready.trim(), "ready", "run B should reach its long sleep before run A starts");

		let shell_a = Shell::new(None);
		let (tx_a, rx_a) = flume::unbounded::<String>();
		let handle_a = tokio::spawn(async move {
			shell_a
				.run(
					ShellRunOptions {
						command: "/bin/sh -c 'printf \"%d\\n\" \"$$\"; sleep 2'".into(),
						..Default::default()
					},
					Some(tx_a),
					CancelToken::default(),
				)
				.await
		});

		let mut a_output = String::new();
		let a_child_pid = time::timeout(Duration::from_secs(5), async {
			loop {
				let chunk = rx_a
					.recv_async()
					.await
					.expect("run A ended before printing its child pid");
				a_output.push_str(&chunk);
				if let Some(line_end) = a_output.find('\n') {
					return a_output[..line_end]
						.trim()
						.parse::<i32>()
						.expect("run A pid line should be an integer");
				}
			}
		})
		.await
		.expect("timed out waiting for run A child pid");
		assert!(a_child_pid > 0, "got non-positive run A child pid: {a_child_pid}");

		abort_b.abort(AbortReason::Signal);

		let result_a = time::timeout(Duration::from_secs(10), handle_a)
			.await
			.expect("run A timed out")
			.expect("run A task panicked")
			.expect("run A failed");
		let result_b = time::timeout(Duration::from_secs(10), handle_b)
			.await
			.expect("run B timed out")
			.expect("run B task panicked")
			.expect("run B failed");

		assert_eq!(result_a.exit_code, Some(0), "cancelling run B must not SIGTERM run A's child");
		assert!(!result_a.cancelled, "run A was never cancelled");
		assert!(result_b.cancelled, "run B should report cancellation");
	}

	/// Cancelling while `Shell::run` is still sourcing a snapshot must terminate
	/// the foreground process spawned by that snapshot. The snapshot runs before
	/// the user command, so this specifically guards the shared cancel token and
	/// spawn registry wiring passed into `source_snapshot`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn cancelling_while_sourcing_snapshot_kills_snapshot_foreground_child() {
		let _guard = shell_test_lock().lock().await;
		let root = unique_temp_dir("snapshot-cancel");
		let snapshot_path = root.join("snapshot.sh");
		let pid_path = root.join("snapshot-child.pid");
		let escaped_pid_path = pid_path.to_string_lossy().replace('\'', "'\\''");
		std::fs::write(
			&snapshot_path,
			format!(
				"/bin/sh -c 'printf \"%d\\n\" \"$$\" > \"$1\"; sleep 30' sh '{escaped_pid_path}'\n"
			),
		)
		.expect("write snapshot file");

		let shell = Shell::new(Some(ShellOptions {
			snapshot_path: Some(snapshot_path.to_string_lossy().into_owned()),
			..Default::default()
		}));
		let mut cancel_token = CancelToken::default();
		let abort_token = cancel_token.emplace_abort_token();
		let run_handle = tokio::spawn(async move {
			shell
				.run(
					ShellRunOptions { command: "printf done".into(), ..Default::default() },
					None,
					cancel_token,
				)
				.await
		});

		let child_pid = time::timeout(Duration::from_secs(5), async {
			loop {
				if let Ok(pid_text) = std::fs::read_to_string(&pid_path)
					&& let Ok(pid) = pid_text.trim().parse::<i32>()
					&& pid > 0
				{
					return pid;
				}
				time::sleep(Duration::from_millis(20)).await;
			}
		})
		.await
		.expect("timed out waiting for snapshot foreground child to write its positive PID");

		abort_token.abort(AbortReason::Signal);

		let result = time::timeout(Duration::from_secs(10), run_handle)
			.await
			.expect("timed out waiting for cancellation while sourcing snapshot")
			.expect("snapshot sourcing run task panicked")
			.expect("shell run failed while cancelling snapshot sourcing");
		assert!(result.cancelled, "cancelling while sourcing a snapshot should report cancellation");
		assert_eq!(
			result.exit_code, None,
			"cancelled snapshot sourcing run should not report an exit code"
		);
		assert!(
			!result.timed_out,
			"signal cancellation during snapshot sourcing must not report timeout"
		);

		let child_dead = time::timeout(Duration::from_secs(5), async {
			loop {
				// SAFETY: `child_pid` came from the foreground `/bin/sh` spawned by the
				// snapshot; `kill(pid, 0)` only probes whether that process still exists.
				let kill_result = unsafe { libc::kill(child_pid, 0) };
				if kill_result == -1 {
					let err = std::io::Error::last_os_error();
					if err.raw_os_error() == Some(libc::ESRCH) {
						return;
					}
					panic!(
						"kill({child_pid}, 0) failed with unexpected error while checking snapshot \
						 child cleanup: {err}"
					);
				}
				time::sleep(Duration::from_millis(20)).await;
			}
		})
		.await;
		let _ = std::fs::remove_dir_all(&root);
		assert!(
			child_dead.is_ok(),
			"snapshot foreground child PID {child_pid} was still alive after cancelling while \
			 sourcing snapshot; cancel bridge did not terminate the snapshot-spawned process"
		);
	}

	/// Regression for the `suspended (tty input)` bug: an **interactive child
	/// inside a pipeline** (`zsh -i ... | awk`) used to stay in the host
	/// session, open `/dev/tty`, `tcsetpgrp` itself to the foreground, and
	/// leave the embedded host (Veyyon) stopped on its next tty read. The
	/// earlier embedded-host fix carved pipelines out of `detach_session`
	/// because a later stage that `setpgid`-joined a detached leader failed
	/// with EPERM.
	///
	/// This test boots a real embedded `BrushShell` and runs a two-stage
	/// pipeline whose first stage prints its PID then sleeps (forwarded to us
	/// by `cat`). It asserts two contracts at once:
	///   1. the first stage runs in its **own session** (`getsid == own pid`),
	///      so it can never reach the host's controlling tty — guards the
	///      decision; and
	///   2. the pipeline still exits **successfully**, proving the second stage
	///      spawned without the cross-session `setpgid` EPERM — guards the
	///      wiring that skips `process_group(...)` for detached children.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn embedded_pipeline_stage_runs_in_its_own_session() {
		use std::io::Read as _;

		// SAFETY: `getsid(0)` only queries the current process session; checked
		// below. In a PID namespace (containerized CI) the host's session leader
		// can live outside the namespace, so `getsid(0)` reports 0, not an error;
		// only -1 is a real failure.
		let host_sid = unsafe { libc::getsid(0) };
		assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());

		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");

		let (mut reader, writer) = pipe_to_files("e2e-pipe").expect("pipe");
		let stdout_file = OpenFile::from(writer.try_clone().expect("clone"));
		let stderr_file = OpenFile::from(writer);

		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null stdin"));
		params.set_fd(OpenFiles::STDOUT_FD, stdout_file);
		params.set_fd(OpenFiles::STDERR_FD, stderr_file);

		let (pid_tx, pid_rx) = tokio::sync::oneshot::channel::<i32>();
		let reader_handle = tokio::task::spawn_blocking(move || {
			let mut buf = Vec::new();
			let mut chunk = [0u8; 64];
			let mut pid_tx = Some(pid_tx);
			while let Ok(n) = reader.read(&mut chunk)
				&& n > 0
			{
				buf.extend_from_slice(&chunk[..n]);
				if pid_tx.is_some()
					&& let Some(line_end) = buf.iter().position(|&byte| byte == b'\n')
					&& let Ok(line) = std::str::from_utf8(&buf[..line_end])
					&& let Ok(pid) = line.trim().parse::<i32>()
				{
					let _ = pid_tx
						.take()
						.expect("pid sender should be present")
						.send(pid);
				}
			}
			buf
		});

		let shell_handle = tokio::spawn(async move {
			let source_info = SourceInfo::from("veyyon-natives:test");
			// First stage prints its own PID and sleeps; `cat` forwards the PID
			// line to our reader and exits on EOF. The first stage leads the
			// pipeline's process group, the second (`cat`) is the join-or-detach
			// stage that would EPERM without the wiring fix.
			let exec = session
				.shell
				.run_string(
					"/bin/sh -c 'printf \"%d\\n\" \"$$\"; sleep 1' | /bin/cat",
					&source_info,
					&params,
				)
				.await
				.expect("run_string");
			drop(params);
			(session, exec)
		});

		let child_pid = time::timeout(Duration::from_secs(5), pid_rx)
			.await
			.expect("timed out waiting for first-stage PID")
			.expect("reader closed pid channel without sending");
		assert!(child_pid > 0, "got non-positive child pid: {child_pid}");

		// SAFETY: `child_pid` is a live positive PID (still in `sleep`); the return
		// value is checked.
		let child_sid = unsafe { libc::getsid(child_pid) };
		assert!(
			child_sid > 0,
			"getsid({child_pid}) failed: {} (child may have already exited)",
			std::io::Error::last_os_error(),
		);

		let (_session, exec) = time::timeout(Duration::from_secs(5), shell_handle)
			.await
			.expect("shell timed out")
			.expect("shell task panicked");
		// Guards the wiring: the second stage spawned without a cross-session
		// `setpgid` EPERM, so the whole pipeline succeeded.
		assert!(
			matches!(exec.exit_code, ExecutionExitCode::Success),
			"pipeline did not succeed (second stage may have hit setpgid EPERM): {}",
			exit_code(&exec),
		);
		let _ = time::timeout(Duration::from_secs(2), reader_handle).await;

		// Guards the decision: a pipeline stage must not share the host session,
		// or it could seize the controlling tty and SIGTTIN the host.
		assert_ne!(
			child_sid, host_sid,
			"pipeline stage PID {child_pid} inherited host session {host_sid}; it could seize the \
			 controlling tty — the pipeline tty-suspend bug is back",
		);
		assert_eq!(
			child_sid, child_pid,
			"pipeline stage PID {child_pid} should be its own session leader after setsid",
		);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_accepts_last_background_process_id() {
		let options = ShellExecuteOptions {
			command: "/bin/sh -c 'exit 7' & mover=$!; wait \"$mover\"".to_string(),
			..Default::default()
		};

		let result = execute_shell(options, None, CancelToken::default())
			.await
			.expect("execute should succeed");

		assert_eq!(result.exit_code, Some(7));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_n_p_records_completed_process_id() {
		let options = ShellExecuteOptions {
			command: "/bin/sh -c 'sleep 0.2; exit 42' & slow=$!; /bin/sh -c 'exit 13' & fast=$!; \
			          wait -n -p hit \"$slow\" \"$fast\"; status=$?; wait \"$slow\"; [ \"$status\" \
			          -eq 13 ] && [ \"$hit\" = \"$fast\" ]"
				.to_string(),
			..Default::default()
		};

		let result = execute_shell(options, None, CancelToken::default())
			.await
			.expect("execute should succeed");

		assert_eq!(result.exit_code, Some(0));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_f_accepts_process_id() {
		let options = ShellExecuteOptions {
			command: "/bin/sh -c 'exit 5' & child=$!; wait -f \"$child\"".to_string(),
			..Default::default()
		};

		let result = execute_shell(options, None, CancelToken::default())
			.await
			.expect("execute should succeed");

		assert_eq!(result.exit_code, Some(5));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
	}
	#[tokio::test]
	async fn abort_state_signals_cancel_token() {
		let abort_state = ShellAbortState::default();
		let mut cancel_token = CancelToken::default();
		let abort_token = cancel_token.emplace_abort_token();

		abort_state.set(abort_token).await;
		abort_state.abort().await;

		let reason = time::timeout(Duration::from_millis(100), cancel_token.wait())
			.await
			.expect("cancel token should be signalled");
		assert!(matches!(reason, AbortReason::Signal));
	}

	#[tokio::test]
	async fn read_output_stops_when_cancelled_before_pipe_eof() {
		let (reader, _writer) = pipe_to_files("test").expect("test pipe should be created");
		let cancel = CancellationToken::new();
		let (activity_tx, _activity_rx) = flume::bounded(1);
		let handle = tokio::spawn(read_output(reader, None, cancel.clone(), activity_tx));

		time::sleep(Duration::from_millis(10)).await;
		cancel.cancel();

		time::timeout(Duration::from_millis(100), handle)
			.await
			.expect("reader task should stop after cancellation")
			.expect("reader task should not panic");
	}

	/// Feed `parts` through `read_output_buffered` as separate reads and return
	/// the concatenated streamed chunks with the final buffered text.
	async fn buffered_read_of(parts: &[&[u8]]) -> (String, BufferedOutput) {
		use std::io::Write as _;

		let (reader, mut writer) = pipe_to_files("test").expect("test pipe should be created");
		let (chunk_tx, chunk_rx) = flume::unbounded::<String>();
		let (activity_tx, _activity_rx) = flume::bounded(1);
		let handle = tokio::spawn(read_output_buffered(
			reader,
			Some(chunk_tx),
			CancellationToken::new(),
			activity_tx,
			1 << 20,
		));
		for part in parts {
			writer.write_all(part).expect("write to test pipe");
			writer.flush().expect("flush test pipe");
			time::sleep(Duration::from_millis(50)).await;
		}
		drop(writer);
		let output = time::timeout(Duration::from_secs(5), handle)
			.await
			.expect("reader should finish at EOF")
			.expect("reader task should not panic");
		let mut streamed = String::new();
		while let Ok(chunk) = chunk_rx.try_recv() {
			streamed.push_str(&chunk);
		}
		(streamed, output)
	}

	/// A multibyte character split across two reads is streamed whole, and the
	/// streamed text equals the final buffered text. On a GBK host (ACP 936) the
	/// pair `d6 d0 ce c4` must read as 中文, not as four U+FFFD.
	#[tokio::test]
	async fn buffered_reader_streams_split_pair_and_matches_final_text() {
		let (streamed, output) = buffered_read_of(&[&[0xd6], &[0xd0, 0xce], &[0xc4, b'\n']]).await;
		assert_eq!(streamed, output.text, "streamed chunks must equal the buffered text");
		assert_eq!(output.text, decode_bytes(&[0xd6, 0xd0, 0xce, 0xc4, b'\n']));
		#[cfg(windows)]
		{
			// SAFETY: GetACP has no preconditions.
			if unsafe { windows_sys::Win32::Globalization::GetACP() } == 936 {
				assert_eq!(output.text, "中文\n");
			}
		}

		let (streamed, output) = buffered_read_of(&[&[0xe4], &[0xb8, 0xad]]).await;
		assert_eq!(streamed, "中");
		assert_eq!(output.text, "中");
	}

	/// A byte sequence still incomplete at EOF is flushed by `decoder.finish()`,
	/// so the streamed text and the buffered text agree on the replacement.
	#[tokio::test]
	async fn buffered_reader_flushes_incomplete_tail_at_eof() {
		let (streamed, output) = buffered_read_of(&[b"ok ", &[0xe4]]).await;
		assert_eq!(output.text, "ok \u{FFFD}");
		assert_eq!(streamed, output.text, "finish() must flush the held byte to the stream");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn execute_shell_streams_separates_stdout_and_stderr() {
		let (stdout_tx, stdout_rx) = flume::unbounded::<Bytes>();
		let (stderr_tx, stderr_rx) = flume::unbounded::<Bytes>();
		let options = ShellExecuteOptions {
			command: "echo out; echo err 1>&2".to_string(),
			..Default::default()
		};
		let streams = StreamSinks { stdout: Some(stdout_tx), stderr: Some(stderr_tx) };
		let result = execute_shell_streams(options, streams, CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));
		assert!(!result.cancelled);

		let mut stdout = Vec::new();
		while let Ok(chunk) = stdout_rx.recv_async().await {
			stdout.extend_from_slice(&chunk);
		}
		let mut stderr = Vec::new();
		while let Ok(chunk) = stderr_rx.recv_async().await {
			stderr.extend_from_slice(&chunk);
		}
		assert_eq!(stdout, b"out\n");
		assert_eq!(stderr, b"err\n");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn execute_shell_streams_works_when_sinks_are_none() {
		// Both sinks `None` — pipes must still drain so the child can exit.
		let options = ShellExecuteOptions {
			command: "yes done | head -n 100 1>&2; echo final".to_string(),
			..Default::default()
		};
		let result = execute_shell_streams(options, StreamSinks::default(), CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));
	}

	/// Brush expands `$env:NAME` against the `env` shell variable by default,
	/// collapsing PowerShell references like `Write-Host $env:OMPCODE` to
	/// `:OMPCODE`. The session-level fallback below defines `env=$env` so the
	/// expansion is the literal `$env:OMPCODE`, preserving the PowerShell
	/// token when the command is forwarded to a child shell.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn powershell_env_reference_survives_brush_expansion() {
		let (tx, rx) = flume::unbounded::<Bytes>();
		let options = ShellExecuteOptions {
			command: "printf '%s' \"$env:SystemRoot\"".to_string(),
			..Default::default()
		};
		let streams = StreamSinks { stdout: Some(tx), stderr: None };
		let result = execute_shell_streams(options, streams, CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));

		let mut stdout = Vec::new();
		while let Ok(chunk) = rx.recv_async().await {
			stdout.extend_from_slice(&chunk);
		}
		assert_eq!(stdout, b"$env:SystemRoot");
	}

	/// A user assignment to `env` in the command itself must shadow the
	/// session-level fallback so callers that genuinely use a POSIX variable
	/// named `env` see their value, not the literal `$env`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn user_env_assignment_shadows_powershell_fallback() {
		let (tx, rx) = flume::unbounded::<Bytes>();
		let options = ShellExecuteOptions {
			command: "env=prod; printf '%s' \"$env:8080\"".to_string(),
			..Default::default()
		};
		let streams = StreamSinks { stdout: Some(tx), stderr: None };
		let result = execute_shell_streams(options, streams, CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));

		let mut stdout = Vec::new();
		while let Ok(chunk) = rx.recv_async().await {
			stdout.extend_from_slice(&chunk);
		}
		assert_eq!(stdout, b"prod:8080");
	}

	/// Quoted heredoc delimiters at EOF must behave like bash. `brush-parser`
	/// currently rejects that shape unless the input stream ends with a newline,
	/// which surfaced as `unterminated here document sequence; tag(s) [...]` for
	/// normal paste-run Python snippets.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn quoted_heredoc_without_trailing_newline_runs() {
		let (result, output) = run_command_capture(
			"/bin/cat <<'PY'\nhello $USER\nPY",
			None,
			None,
			CancelToken::default(),
		)
		.await;

		assert_eq!(result.exit_code, Some(0));
		assert_eq!(output, "hello $USER\n");
	}

	/// Regression for a Windows/macOS deadlock in
	/// `brush_core::interp::setup_open_file_with_contents`. The body is
	/// 256 KiB — well past the default pipe buffer on every platform
	/// (Windows ~4 KiB, macOS 16-64 KiB, Linux 64 KiB), so any inline
	/// `write_all` on the calling thread blocks forever. The `:` builtin
	/// never reads its stdin, so the only way `echo done` runs is if the
	/// heredoc writer is decoupled from the main thread (or, on Linux,
	/// the pipe buffer was grown via `F_SETPIPE_SZ`). The
	/// `tokio::time::timeout` is the safety net that turns a regression
	/// into a 10 s failure instead of hanging CI for the full
	/// hard-timeout window.
	#[tokio::test(flavor = "multi_thread")]
	async fn large_heredoc_does_not_deadlock() {
		let body = "X".repeat(256 * 1024);
		let command = format!(": <<'EOF'\n{body}\nEOF\necho done");
		let options = ShellExecuteOptions { command, ..Default::default() };

		let result = time::timeout(
			Duration::from_secs(10),
			execute_shell(options, None, CancelToken::default()),
		)
		.await
		.expect("execute_shell hung past 10 s — heredoc writer deadlocked")
		.expect("execute_shell errored");

		assert_eq!(result.exit_code, Some(0), "command did not run to completion");
	}

	/// The `nohup` builtin runs its operand command and surfaces that command's
	/// own exit status — not nohup's (`125`/`126`/`127`) error codes.
	#[tokio::test(flavor = "multi_thread")]
	async fn nohup_builtin_propagates_command_exit_code() {
		let command = if cfg!(windows) {
			"nohup cmd /C exit 7"
		} else {
			"nohup /bin/sh -c 'exit 7'"
		};
		let options = ShellExecuteOptions { command: command.to_string(), ..Default::default() };
		let result = execute_shell(options, None, CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(7));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
	}

	/// `nohup` is a no-op builtin in this embedded shell, but `nohup cmd &`
	/// must still behave like a process-launching background command for `$!`.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn nohup_background_captures_operand_pid() {
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions {
			command: "nohup /bin/sh -c 'exit 0' >/dev/null 2>&1 & pid=$!; printf 'pid=%s\n' \
			          \"$pid\"; test -n \"$pid\""
				.to_string(),
			..Default::default()
		};
		let result = execute_shell(options, Some(tx), CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));
		assert!(!result.cancelled);
		assert!(!result.timed_out);

		let mut out = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			out.push_str(&chunk);
		}
		let pid = out
			.trim()
			.strip_prefix("pid=")
			.expect("nohup background PID output should include pid= prefix");
		assert!(pid.parse::<i32>().is_ok_and(|pid| pid > 0), "invalid PID output: {out:?}");
	}

	/// `nohup` with no operand mirrors coreutils: a `missing operand` diagnostic
	/// and exit code 125 (a nohup-level error, distinct from any command code).
	#[tokio::test(flavor = "multi_thread")]
	async fn nohup_builtin_without_command_reports_missing_operand() {
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions { command: "nohup".to_string(), ..Default::default() };
		let result = execute_shell(options, Some(tx), CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(125));
		let mut out = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			out.push_str(&chunk);
		}
		assert!(
			out.contains("missing operand"),
			"expected a missing-operand diagnostic, got: {out:?}"
		);
	}

	/// The contract that makes this a *builtin* and not the external tool: the
	/// child must **not** inherit `SIGHUP = SIG_IGN`. Real `nohup` masks SIGHUP
	/// (and it survives `exec`), so a process launched through `/usr/bin/nohup`
	/// reports `IGN` here; the builtin runs the command as an ordinary
	/// descendant, so it reports `DFL` and dies with the host on hangup. The
	/// probe needs `getsid`-style signal introspection, so it is gated on
	/// `python3` (skipped, not failed, when absent — matching the embedded
	/// session-detach e2e suite).
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn nohup_builtin_does_not_mask_sighup() {
		let python_ok = std::process::Command::new("python3")
			.arg("-c")
			.arg("pass")
			.stdout(std::process::Stdio::null())
			.stderr(std::process::Stdio::null())
			.status()
			.is_ok_and(|status| status.success());
		if !python_ok {
			eprintln!("skipping nohup_builtin_does_not_mask_sighup: python3 unavailable");
			return;
		}

		let probe = "import signal,sys; sys.stdout.write('IGN' if \
		             signal.getsignal(signal.SIGHUP)==signal.SIG_IGN else 'DFL')";
		let (tx, rx) = flume::unbounded::<String>();
		let options = ShellExecuteOptions {
			command: format!("nohup python3 -c \"{probe}\""),
			..Default::default()
		};
		let result = execute_shell(options, Some(tx), CancelToken::default())
			.await
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));
		let mut out = String::new();
		while let Ok(chunk) = rx.recv_async().await {
			out.push_str(&chunk);
		}
		assert!(
			out.contains("DFL") && !out.contains("IGN"),
			"builtin nohup masked SIGHUP like the external tool (output: {out:?})",
		);
	}

	/// Regression for #4078: the JS bridge hands the pipe readers a *bounded*
	/// chunk channel. With a consumer slower than the producer the readers
	/// must park on `send_async` (backpressuring the child through its pipe)
	/// rather than buffer unboundedly — and, unlike a drop-on-full design,
	/// every produced byte must still reach the consumer.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn streaming_output_backpressures_on_bounded_channel_without_loss() {
		const TOTAL_BYTES: usize = 1_048_576;
		let (tx, rx) = flume::bounded::<String>(4);
		let options = ShellExecuteOptions {
			command: format!("yes x | head -c {TOTAL_BYTES}"),
			..Default::default()
		};
		let run = tokio::spawn(execute_shell(options, Some(tx), CancelToken::default()));

		let mut received = 0usize;
		while let Ok(chunk) = rx.recv_async().await {
			received += chunk.len();
			// Slow consumer: forces the bounded queue to fill and the readers
			// to park between chunks.
			time::sleep(Duration::from_micros(50)).await;
		}

		let result = time::timeout(Duration::from_secs(30), run)
			.await
			.expect("command should finish despite backpressure")
			.expect("run task should not panic")
			.expect("execute should succeed");
		assert_eq!(result.exit_code, Some(0));
		assert!(!result.cancelled);
		assert!(!result.timed_out);
		assert_eq!(received, TOTAL_BYTES, "streamed bytes were dropped under backpressure");
	}
	#[cfg(windows)]
	const LONG_DIR_NAME: &str = "a_very_long_directory_name_for_testing";

	#[cfg(windows)]
	fn short_name_of(path: &std::path::Path) -> std::path::PathBuf {
		use std::os::windows::ffi::{OsStrExt, OsStringExt};
		let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
		// SAFETY: `wide` is NUL-terminated; a null buffer with length 0 asks
		// only for the required size.
		let needed = unsafe {
			windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(
				wide.as_ptr(),
				std::ptr::null_mut(),
				0,
			)
		};
		assert!(needed > 0, "GetShortPathNameW failed for {}", path.display());
		let mut buf = vec![0u16; needed as usize];
		// SAFETY: `wide` is NUL-terminated and `buf` is writable for
		// `buf.len()` u16s.
		let written = unsafe {
			windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(
				wide.as_ptr(),
				buf.as_mut_ptr(),
				buf.len() as u32,
			)
		};
		assert!(written > 0, "GetShortPathNameW fill failed for {}", path.display());
		buf.truncate(written as usize);
		std::path::PathBuf::from(std::ffi::OsString::from_wide(&buf))
	}

	#[cfg(windows)]
	fn short_alias_fixture()
	-> Option<(veyyon_test_scratch::TempTree, std::path::PathBuf, std::path::PathBuf)> {
		let root = veyyon_test_scratch::scratch_dir("shell-short-alias");
		let long = root.join(LONG_DIR_NAME);
		std::fs::create_dir(&long).expect("create long-named dir");
		let short = short_name_of(&long);
		(short.file_name() != long.file_name()).then_some((root, long, short))
	}

	#[cfg(windows)]
	fn short_temp_fixture()
	-> Option<(std::path::PathBuf, std::path::PathBuf, Option<veyyon_test_scratch::TempTree>)> {
		let host_temp = std::env::temp_dir();
		let expanded_host_temp = brush_core::sys::fs::expand_to_long_path(&host_temp);
		if host_temp != expanded_host_temp {
			return Some((host_temp, expanded_host_temp, None));
		}
		let (root, long, short) = short_alias_fixture()?;
		Some((short, brush_core::sys::fs::expand_to_long_path(&long), Some(root)))
	}

	#[cfg(windows)]
	async fn assert_cd_temp_matches_pwd(shell: &mut BrushShell, expected: &std::path::Path) {
		let expected_str = expected.to_string_lossy().into_owned();
		let mut params = shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null stdin"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null stdout"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null stderr"));
		let result = shell
			.run_string("cd \"$TEMP\"", &SourceInfo::from("pi-shell:test"), &params)
			.await
			.expect("cd inherited TEMP");
		assert_eq!(exit_code(&result), 0);
		assert_eq!(shell.working_dir(), expected);
		for key in ["TEMP", "TMP", "TMPDIR", "PWD"] {
			assert_eq!(shell.env_str(key).as_deref(), Some(expected_str.as_str()), "{key}");
		}
	}

	/// Host TEMP/TMP paths must not export the short profile spelling after
	/// entering the directory.
	#[cfg(windows)]
	#[tokio::test]
	async fn inherited_short_temp_matches_pwd_after_cd() {
		let Some((short, expected, _guard)) = short_temp_fixture() else {
			return;
		};
		let mut shell = BrushShell::builder()
			.do_not_inherit_env(true)
			.profile(ProfileLoadBehavior::Skip)
			.rc(RcLoadBehavior::Skip)
			.builtins(default_builtins(BuiltinSet::BashMode))
			.working_dir(short.parent().expect("parent").to_path_buf())
			.build()
			.await
			.expect("build shell");

		copy_env_into_shell(
			&mut shell,
			["TEMP", "TMP", "TMPDIR"]
				.into_iter()
				.map(|key| (std::ffi::OsString::from(key), short.as_os_str().to_os_string())),
		)
		.expect("inherit temp vars");

		assert_cd_temp_matches_pwd(&mut shell, &expected).await;
	}

	#[cfg(windows)]
	#[tokio::test(flavor = "multi_thread")]
	async fn session_env_short_temp_matches_pwd_after_cd() {
		let Some((short, expected, _guard)) = short_temp_fixture() else {
			return;
		};
		let short_str = short.to_str().expect("utf8 short temp").to_string();
		let env = ["TEMP", "TMP", "TMPDIR"]
			.into_iter()
			.map(|key| (key.to_string(), short_str.clone()))
			.collect();
		let config =
			ShellConfig { session_env: Some(env), snapshot_path: None, minimizer: None };
		let mut session = create_session(&config).await.expect("create_session");

		assert_cd_temp_matches_pwd(&mut session.shell, &expected).await;
	}

	#[cfg(windows)]
	#[tokio::test(flavor = "multi_thread")]
	async fn inherited_temp_keys_fold_to_uppercase() {
		let env = [
			("Temp".to_string(), "rel\\temp".to_string()),
			("Tmp".to_string(), "rel\\tmp".to_string()),
			("TmpDir".to_string(), "rel\\tmpdir".to_string()),
		]
		.into_iter()
		.collect();
		let config =
			ShellConfig { session_env: Some(env), snapshot_path: None, minimizer: None };
		let session = create_session(&config).await.expect("create_session");

		assert_eq!(session.shell.env_str("TEMP").as_deref(), Some("rel\\temp"));
		assert_eq!(session.shell.env_str("TMP").as_deref(), Some("rel\\tmp"));
		assert_eq!(session.shell.env_str("TMPDIR").as_deref(), Some("rel\\tmpdir"));
		assert_eq!(session.shell.env_str("Temp"), None);
	}
	#[cfg(unix)]
	async fn kill_test_context() -> (ShellSessionCore, ExecutionParameters) {
		let config = ShellConfig { session_env: None, snapshot_path: None, minimizer: None };
		let session = create_session(&config).await.expect("create_session");
		let mut params = session.shell.default_exec_params();
		params.set_fd(OpenFiles::STDIN_FD, null_file().expect("null stdin"));
		params.set_fd(OpenFiles::STDOUT_FD, null_file().expect("null stdout"));
		params.set_fd(OpenFiles::STDERR_FD, null_file().expect("null stderr"));
		(session, params)
	}

	/// When clap consumes the `--` marker before `execute` (the default-signal
	/// and `-s SIG` forms), a following negative PID is still an operand, not a
	/// signal: `kill -- -<pgid>` defaults to SIGTERM for the group, and
	/// `kill -s TERM -- -<pgid>` sends the named signal to the group.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn kill_builtin_signals_group_when_marker_precedes_negative_pid() {
		let dir = veyyon_test_scratch::scratch_dir("kill-group");
		let default_ready = dir.join("default-ready");
		let named_ready = dir.join("named-ready");
		let spawn_group_leader = |ready: &std::path::Path| {
			tokio::process::Command::new("sh")
				.args([
					"-c",
					"trap 'exit 42' TERM; : > \"$1\"; while :; do sleep 0.05; done",
					"sh",
					ready.to_str().expect("utf8 path"),
				])
				.process_group(0)
				.spawn()
				.expect("group leader")
		};

		let mut default_child = spawn_group_leader(&default_ready);
		let mut named_child = spawn_group_leader(&named_ready);
		let default_pid = default_child.id().expect("default pid");
		let named_pid = named_child.id().expect("named pid");

		let ready_result = tokio::time::timeout(Duration::from_secs(5), async {
			while !default_ready.exists() || !named_ready.exists() {
				tokio::time::sleep(Duration::from_millis(10)).await;
			}
		})
		.await;
		if ready_result.is_err() {
			let _ = (default_child.start_kill(), named_child.start_kill());
			let _ = tokio::join!(default_child.wait(), named_child.wait());
			panic!("group leaders did not install their SIGTERM traps");
		}

		let (mut session, params) = kill_test_context().await;
		let source_info = SourceInfo::from("veyyon-natives:test");
		// Default signal (SIGTERM) with the marker consumed by clap.
		let default_result = session
			.shell
			.run_string(format!("kill -- -{default_pid}"), &source_info, &params)
			.await
			.expect("default kill command");
		// Named signal via -s, marker consumed by clap.
		let named_result = session
			.shell
			.run_string(format!("kill -s TERM -- -{named_pid}"), &source_info, &params)
			.await
			.expect("named kill command");

		let statuses = tokio::time::timeout(Duration::from_secs(5), async {
			tokio::join!(default_child.wait(), named_child.wait())
		})
		.await;
		if statuses.is_err() {
			let _ = (default_child.start_kill(), named_child.start_kill());
			let _ = tokio::join!(default_child.wait(), named_child.wait());
			panic!("marker-preceded negative PID must signal the process group");
		}
		let (default_status, named_status) = statuses.expect("checked timeout");
		assert_eq!(exit_code(&default_result), 0, "`kill -- -<pgid>` should succeed");
		assert_eq!(exit_code(&named_result), 0, "`kill -s TERM -- -<pgid>` should succeed");
		assert_eq!(default_status.expect("default wait").code(), Some(42));
		assert_eq!(named_status.expect("named wait").code(), Some(42));
	}
}

#[cfg(all(test, unix))]
mod a_signal_never_reaches_the_host_or_its_ancestors;

#[cfg(all(test, windows))]
mod a_windows_pipe_reader_does_not_starve_under_blocking_pool_saturation;
#[cfg(all(test, windows))]
mod a_windows_signal_preserves_its_host_and_ancestry;
#[cfg(all(test, windows))]
mod a_windows_spawn_offloads_from_scheduler;
#[cfg(all(test, windows))]
mod a_windows_timeout_stops_an_earlier_background_job_in_the_same_shell;
