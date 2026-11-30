/**
 * Test code, run once before any browser test: refuses to start when a Cupola host already answers
 * on this computer's default port (127.0.0.1:3777).
 *
 * The pairing page looks at that port first and, when a current host answers, starts connecting to
 * it by itself (pages/pair/PairPage.tsx `lookForHost`). On a computer where someone's own Cupola
 * runs, every test that opens the pairing page would pair its throwaway browser with that real host
 * and leave a paired device there (FIX-UPDATE-VERSION, 2026-11-20: three on the owner's MacBook).
 * The tests assume nothing answers there; they run on a Boat box (`clients/chrome/check.sh --browser`).
 */
export default async function defaultPortGuard(): Promise<void> {
  let answered = false;
  try {
    const health = await fetch("http://127.0.0.1:3777/healthz", { signal: AbortSignal.timeout(3_000) });
    answered = health.ok;
  } catch {
    answered = false;
  }
  if (answered) {
    throw new Error(
      "A Cupola host answers on 127.0.0.1:3777 on this computer. These browser tests would pair their throwaway browser with it, " +
        "so they do not run here. Run them where no Cupola is installed (a Boat box: clients/chrome/check.sh --browser).",
    );
  }
}
