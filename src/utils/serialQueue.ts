/**
 * Runs async jobs one at a time, in call order. Each job starts after the
 * previous one settles; a failed job rejects only its own caller and does
 * not stop the jobs after it.
 */
export function createSerialQueue(): <T>(job: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(job: () => Promise<T>): Promise<T> => {
		const result = tail.then(job);
		tail = result.catch(() => undefined);
		return result;
	};
}
