/** The user stopped the run, here or in the side panel that showed it. */
export class RunStoppedError extends Error {
  constructor() {
    super('The run was stopped')
    this.name = 'RunStoppedError'
  }
}
