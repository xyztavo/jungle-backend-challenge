export const ReferenceRetryPolicy = {
  maxAttempts: 12,
  firstDelaySeconds: 5,
  maxDelaySeconds: 15 * 60,

  delaySecondsAfter(attempt: number): number {
    const exponential = this.firstDelaySeconds * 2 ** (attempt - 1);
    return Math.min(this.maxDelaySeconds, exponential);
  },
};
