let launched = false

/** True the first time it is called after the app started, false ever after. */
export function firstLaunch(): boolean {
  if (launched) return false
  launched = true
  return true
}
