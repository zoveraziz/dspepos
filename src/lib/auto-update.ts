// Decides whether an open window should reload itself because a newer build is live.
export function shouldReloadForBuild(opts: {
  mine: string; // the build this window was loaded from ("" when unknown, e.g. local dev)
  latest: string; // the build that is live now ("" when unknown)
  typing: boolean; // the user is typing in a field right now
  modalOpen: boolean; // a dialog / PIN window is open
  alreadyReloadedFor: string; // the build we last reloaded for in this tab (stops reload loops)
}): boolean {
  if (!opts.mine || !opts.latest) return false;
  if (opts.mine === opts.latest) return false;
  if (opts.alreadyReloadedFor === opts.latest) return false;
  if (opts.typing || opts.modalOpen) return false; // never interrupt: try again next minute
  return true;
}
