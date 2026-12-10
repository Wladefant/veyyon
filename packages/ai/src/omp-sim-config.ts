export function ompSimLoopbackOrigin(): string | undefined {
	const url = process.env.VEYYON_OMP_SIM_URL;
	if (!url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(url)) return undefined;
	return URL.parse(url)?.origin;
}

export function ompSimLiveRequested(): boolean {
	return process.env.VEYYON_OMP_SIM_LIVE === "1";
}
