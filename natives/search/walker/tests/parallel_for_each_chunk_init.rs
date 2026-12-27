//! WHY: an upstream sync replaced `parallel_for_each_init` /
//! `execute_candidates_init` with the chunked helpers
//! `parallel_for_each_chunk_init` and `execute_candidate_chunks_init`, and a
//! stale reexport in `lib.rs` broke native builds (Refs #983). The crate had no
//! direct regression pinning the public chunked-init reexports across both the
//! `VEYYON_WALK_WORKERS=1` serial path and the multi-worker pool path.
//!
//! Because `walk_workers()` reads `VEYYON_WALK_WORKERS` once per process
//! through a `LazyLock`, each worker-count scenario runs in a clean child of
//! this test binary with its own environment.

use std::{
	panic::catch_unwind,
	path::PathBuf,
	process::Command,
	sync::{
		Mutex,
		atomic::{AtomicUsize, Ordering},
	},
	thread,
};

use veyyon_walker::{
	FileCandidate, execute_candidate_chunks_init, parallel_for_each_chunk_init, should_parallelize,
	walk_workers,
};

const CHILD_ENV: &str = "VEYYON_WALKER_CHUNK_INIT_TEST_CHILD";
const PARALLEL_THRESHOLD: usize = 256;
const CHUNK_LEN: usize = 32;
const ABOVE_THRESHOLD_LEN: usize = 300;
const BELOW_THRESHOLD_LEN: usize = 255;

struct WorkerState {
	worker_id:   usize,
	chunks_seen: usize,
}

fn in_child(test_name: &str, workers: &str) -> bool {
	if std::env::var_os(CHILD_ENV).is_some() {
		return true;
	}
	let exe = std::env::current_exe().expect("test executable path should resolve");
	let output = Command::new(exe)
		.args([test_name, "--exact", "--test-threads=1"])
		.env(CHILD_ENV, "1")
		.env("VEYYON_WALK_WORKERS", workers)
		.output()
		.expect("child test process should spawn");
	let stdout = String::from_utf8_lossy(&output.stdout);
	let stderr = String::from_utf8_lossy(&output.stderr);
	assert!(
		output.status.success() && stdout.contains("test result: ok. 1 passed"),
		"child test `{test_name}` with VEYYON_WALK_WORKERS={workers} \
		 failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
	);
	false
}

fn make_candidates(count: usize) -> Vec<FileCandidate> {
	(0..count)
		.map(|index| {
			let relative = format!("dir/file-{index:04}.txt");
			FileCandidate {
				path: PathBuf::from(&relative),
				relative,
				mtime: None,
				size: Some(index as f64),
			}
		})
		.collect()
}

fn expected_chunks(len: usize, chunk_len: usize) -> Vec<Vec<usize>> {
	let items: Vec<usize> = (0..len).collect();
	items.chunks(chunk_len).map(<[usize]>::to_vec).collect()
}

fn is_walker_pool_thread() -> bool {
	thread::current()
		.name()
		.is_some_and(|name| name.starts_with("veyyon-walker-"))
}

#[test]
fn worker_count_one_runs_chunked_helpers_serially_past_parallel_threshold() {
	if !in_child("worker_count_one_runs_chunked_helpers_serially_past_parallel_threshold", "1") {
		return;
	}

	assert_eq!(walk_workers(), 1);
	assert!(!should_parallelize(0));
	assert!(!should_parallelize(BELOW_THRESHOLD_LEN));
	assert!(!should_parallelize(PARALLEL_THRESHOLD));
	assert!(!should_parallelize(ABOVE_THRESHOLD_LEN));

	let caller = thread::current().id();
	let items: Vec<usize> = (0..ABOVE_THRESHOLD_LEN).collect();
	let init_calls = AtomicUsize::new(0);
	let observed_chunks = Mutex::new(Vec::<Vec<usize>>::new());
	let max_chunks_per_state = AtomicUsize::new(0);

	parallel_for_each_chunk_init(
		&items,
		CHUNK_LEN,
		|| {
			let worker_id = init_calls.fetch_add(1, Ordering::SeqCst);
			WorkerState { worker_id, chunks_seen: 0 }
		},
		|state, chunk| {
			assert_eq!(thread::current().id(), caller, "worker_count=1 must stay on calling thread");
			assert!(!is_walker_pool_thread(), "worker_count=1 must not use the walker thread pool");
			assert_eq!(state.worker_id, 0);
			assert!(!chunk.is_empty() && chunk.len() <= CHUNK_LEN);
			state.chunks_seen += 1;
			max_chunks_per_state.fetch_max(state.chunks_seen, Ordering::SeqCst);
			observed_chunks
				.lock()
				.expect("observed chunks lock should not be poisoned")
				.push(chunk.to_vec());
			Ok::<(), &'static str>(())
		},
	)
	.expect("serial chunked execution should succeed");

	let expected = expected_chunks(ABOVE_THRESHOLD_LEN, CHUNK_LEN);
	let observed = observed_chunks
		.into_inner()
		.expect("observed chunks lock should not be poisoned");
	assert_eq!(init_calls.load(Ordering::SeqCst), 1, "serial path initializes state once");
	assert_eq!(max_chunks_per_state.load(Ordering::SeqCst), expected.len());
	assert_eq!(observed, expected, "serial path visits chunks in exact order");

	let candidates = make_candidates(ABOVE_THRESHOLD_LEN);
	let candidate_inits = AtomicUsize::new(0);
	let seen_paths = Mutex::new(Vec::<String>::new());
	execute_candidate_chunks_init(
		&candidates,
		CHUNK_LEN,
		|| candidate_inits.fetch_add(1, Ordering::SeqCst),
		|_state, chunk| {
			assert_eq!(thread::current().id(), caller);
			let mut guard = seen_paths
				.lock()
				.expect("seen paths lock should not be poisoned");
			for candidate in chunk {
				guard.push(candidate.relative.clone());
			}
			Ok::<(), &'static str>(())
		},
	)
	.expect("serial candidate chunk execution should succeed");

	let expected_paths: Vec<String> = candidates.iter().map(|c| c.relative.clone()).collect();
	assert_eq!(candidate_inits.load(Ordering::SeqCst), 1);
	assert_eq!(
		seen_paths
			.into_inner()
			.expect("seen paths lock should not be poisoned"),
		expected_paths
	);

	// Serial error propagation stops immediately without visiting later chunks.
	let chunks_before_err = AtomicUsize::new(0);
	let err = parallel_for_each_chunk_init(
		&items,
		CHUNK_LEN,
		|| (),
		|_state, chunk| {
			let seen = chunks_before_err.fetch_add(1, Ordering::SeqCst) + 1;
			if seen == 3 {
				assert_eq!(chunk[0], CHUNK_LEN * 2);
				Err("serial-stop")
			} else {
				Ok(())
			}
		},
	);
	assert_eq!(err, Err("serial-stop"));
	assert_eq!(chunks_before_err.load(Ordering::SeqCst), 3);

	// Empty slice visits zero chunks.
	let empty: &[usize] = &[];
	let empty_chunks = AtomicUsize::new(0);
	parallel_for_each_chunk_init(
		empty,
		CHUNK_LEN,
		|| (),
		|_state, _chunk| {
			empty_chunks.fetch_add(1, Ordering::SeqCst);
			Ok::<(), &'static str>(())
		},
	)
	.expect("empty slice should succeed");
	assert_eq!(empty_chunks.load(Ordering::SeqCst), 0);

	// Zero chunk length panics as documented.
	let zero_result = catch_unwind(|| {
		let items = vec![0_usize; ABOVE_THRESHOLD_LEN];
		let _ = parallel_for_each_chunk_init(&items, 0, || (), |_state, _chunk| Ok::<(), ()>(()));
	});
	assert!(zero_result.is_err(), "chunk_len == 0 must panic on serial path");
}

#[test]
fn worker_count_four_uses_serial_below_threshold_and_walker_pool_at_threshold() {
	if !in_child("worker_count_four_uses_serial_below_threshold_and_walker_pool_at_threshold", "4") {
		return;
	}

	assert_eq!(walk_workers(), 4);
	assert!(!should_parallelize(0));
	assert!(!should_parallelize(BELOW_THRESHOLD_LEN));
	assert!(should_parallelize(PARALLEL_THRESHOLD));
	assert!(should_parallelize(ABOVE_THRESHOLD_LEN));

	// Below PARALLEL_MIN_FILES (256), execution stays serial even with 4 workers.
	let caller = thread::current().id();
	let small_items: Vec<usize> = (0..BELOW_THRESHOLD_LEN).collect();
	let small_inits = AtomicUsize::new(0);
	let small_chunks = Mutex::new(Vec::<Vec<usize>>::new());
	parallel_for_each_chunk_init(
		&small_items,
		CHUNK_LEN,
		|| small_inits.fetch_add(1, Ordering::SeqCst),
		|_state, chunk| {
			assert_eq!(
				thread::current().id(),
				caller,
				"below-threshold work must stay serial on calling thread"
			);
			small_chunks
				.lock()
				.expect("small chunks lock should not be poisoned")
				.push(chunk.to_vec());
			Ok::<(), &'static str>(())
		},
	)
	.expect("below-threshold chunk execution should succeed");

	assert_eq!(small_inits.load(Ordering::SeqCst), 1);
	assert_eq!(
		small_chunks
			.into_inner()
			.expect("small chunks lock should not be poisoned"),
		expected_chunks(BELOW_THRESHOLD_LEN, CHUNK_LEN)
	);

	// At/above PARALLEL_MIN_FILES, execution enters the centralized walker pool.
	let items: Vec<usize> = (0..ABOVE_THRESHOLD_LEN).collect();
	let parallel_inits = AtomicUsize::new(0);
	let parallel_chunks = Mutex::new(Vec::<Vec<usize>>::new());
	parallel_for_each_chunk_init(
		&items,
		CHUNK_LEN,
		|| {
			let worker_id = parallel_inits.fetch_add(1, Ordering::SeqCst);
			WorkerState { worker_id, chunks_seen: 0 }
		},
		|state, chunk| {
			assert!(
				is_walker_pool_thread(),
				"above-threshold work must run on the veyyon-walker thread pool, got {:?}",
				thread::current().name()
			);
			assert!(!chunk.is_empty() && chunk.len() <= CHUNK_LEN);
			state.chunks_seen += 1;
			assert!(state.chunks_seen >= 1);
			assert!(
				state.worker_id < parallel_inits.load(Ordering::SeqCst),
				"worker state id must come from an observed init() call"
			);
			parallel_chunks
				.lock()
				.expect("parallel chunks lock should not be poisoned")
				.push(chunk.to_vec());
			Ok::<(), &'static str>(())
		},
	)
	.expect("parallel chunked execution should succeed");

	assert!(parallel_inits.load(Ordering::SeqCst) >= 1, "parallel workers should initialize state");
	let mut observed = parallel_chunks
		.into_inner()
		.expect("parallel chunks lock should not be poisoned");
	observed.sort_by_key(|chunk| chunk[0]);
	assert_eq!(
		observed,
		expected_chunks(ABOVE_THRESHOLD_LEN, CHUNK_LEN),
		"parallel chunk partition must match serial partition exactly"
	);

	// `execute_candidate_chunks_init` preserves full candidate parity in parallel.
	let candidates = make_candidates(ABOVE_THRESHOLD_LEN);
	let seen_paths = Mutex::new(Vec::<String>::new());
	execute_candidate_chunks_init(
		&candidates,
		CHUNK_LEN,
		|| Vec::<String>::with_capacity(CHUNK_LEN),
		|scratch, chunk| {
			assert!(is_walker_pool_thread(), "candidate chunk work must run on the walker pool");
			scratch.clear();
			for candidate in chunk {
				scratch.push(candidate.relative.clone());
			}
			seen_paths
				.lock()
				.expect("seen paths lock should not be poisoned")
				.extend(scratch.iter().cloned());
			Ok::<(), &'static str>(())
		},
	)
	.expect("parallel candidate chunk execution should succeed");

	let mut actual_paths = seen_paths
		.into_inner()
		.expect("seen paths lock should not be poisoned");
	actual_paths.sort();
	let expected_paths: Vec<String> = candidates.iter().map(|c| c.relative.clone()).collect();
	assert_eq!(actual_paths, expected_paths);

	// Chunk length larger than slice length produces one whole-slice chunk on pool.
	let oversized_chunks = Mutex::new(Vec::<usize>::new());
	parallel_for_each_chunk_init(
		&items,
		ABOVE_THRESHOLD_LEN + 64,
		|| (),
		|_state, chunk| {
			assert!(is_walker_pool_thread());
			oversized_chunks
				.lock()
				.expect("oversized chunks lock should not be poisoned")
				.push(chunk.len());
			Ok::<(), &'static str>(())
		},
	)
	.expect("oversized chunk_len should succeed");
	assert_eq!(
		oversized_chunks
			.into_inner()
			.expect("oversized chunks lock should not be poisoned"),
		vec![ABOVE_THRESHOLD_LEN]
	);

	// Error propagation returns the failure from the parallel pool.
	let err = parallel_for_each_chunk_init(
		&items,
		CHUNK_LEN,
		|| (),
		|_state, chunk| {
			if chunk.contains(&128) {
				Err("parallel-stop")
			} else {
				Ok(())
			}
		},
	);
	assert_eq!(err, Err("parallel-stop"));

	// Zero chunk length panics on the parallel path as documented.
	let zero_result = catch_unwind(|| {
		let items = vec![0_usize; ABOVE_THRESHOLD_LEN];
		let _ = parallel_for_each_chunk_init(&items, 0, || (), |_state, _chunk| Ok::<(), ()>(()));
	});
	assert!(zero_result.is_err(), "chunk_len == 0 must panic on parallel path");
}
