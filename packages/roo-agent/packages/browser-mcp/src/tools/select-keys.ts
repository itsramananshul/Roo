import {
  alreadyChosen,
  refusal,
  resolveChoice,
  type SelectOutcome,
} from './select-match'

/**
 * Choosing in a list with the arrow keys and Enter, for a list whose options
 * cannot be clicked. Ant Design keeps the rows it shows out of the
 * accessibility tree; the options in there are a list of no size for screen
 * readers, holding the active option and its two neighbours. The control names
 * the active one in `aria-activedescendant`, which is what the keys move.
 */

export interface ListOption {
  id: string
  label: string
  disabled: boolean
  selected: boolean
}

export interface ListState {
  /** Id of the option the keys are on; empty when they are on none. */
  active: string
  expanded: string | null
  /** The options in the page now, in the list of the active one. */
  options: ListOption[]
}

export const LIST_STATE_FN = `function(){
  var active=this.getAttribute('aria-activedescendant')||'';
  var at=active&&this.getRootNode().getElementById(active);
  var out={active:at?active:'',expanded:this.getAttribute('aria-expanded'),options:[]};
  var list=at&&at.closest('[role=listbox]');
  if(list) out.options=Array.from(list.querySelectorAll('[role=option][id]')).map(function(o){return {
    id:o.id,label:(o.getAttribute('aria-label')||o.textContent||'').replace(/\\s+/g,' ').trim(),
    disabled:o.getAttribute('aria-disabled')==='true',selected:o.getAttribute('aria-selected')==='true'}});
  return out;
}`

/** How long the page may take to move on after a key. */
const STEP_LIMIT_MS = 500
const STEP_POLL_MS = 10
/** Longest walk through a list. */
const WALK_LIMIT_MS = 10_000

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Undefined when the control does not say which option its keys are on. */
export async function chooseByKeys(
  read: () => Promise<ListState>,
  press: (key: string) => Promise<void>,
  value: string,
): Promise<SelectOutcome | undefined> {
  const stopAt = Date.now() + WALK_LIMIT_MS
  const seen = new Map<string, ListOption>()
  let now: ListState = { active: '', expanded: null, options: [] }

  const look = async () => {
    now = await read()
    for (const option of now.options) seen.set(option.id, option)
  }
  /** Presses an arrow key; false when the list ends there. */
  const step = async (key: string) => {
    const from = now.active
    const giveUpAt = Date.now() + STEP_LIMIT_MS
    await press(key)
    do {
      await look()
      if (now.active && now.active !== from) return true
      await pause(STEP_POLL_MS)
    } while (Date.now() < giveUpAt)
    return false
  }
  /**
   * Down until the list has gone round, or to its end and then up the same way.
   * False when time ran out before the option was reached or all were passed.
   */
  const walk = async (reached: () => boolean) => {
    if (reached()) return true
    for (const key of ['ArrowDown', 'ArrowUp']) {
      const start = now.active
      while (await step(key)) {
        if (reached() || now.active === start) return true
        if (Date.now() > stopAt) return false
      }
    }
    return true
  }

  await look()
  if (!now.active && !(await step('ArrowDown'))) return undefined

  const walked = await walk(() => seen.get(now.active)?.label === value)
  const options = [...seen.values()]
  // A better match may still come further down.
  if (!walked) {
    return refusal(
      'option_not_found',
      `act select: "${value}" is not among the first ${options.length} options. The list is longer: type into the control to shorten it.`,
      {
        options: options.slice(0, 50).map((option) => option.label),
        optionsTotal: options.length,
      },
    )
  }
  const choice = resolveChoice(options, value)
  if ('ok' in choice) return choice
  const { id, label } = options[choice.index] as ListOption
  const atOption = () => now.active === id
  await walk(atOption)

  // Some lists mark the option the keys are on as selected, others the chosen
  // ones, which Enter would take away again. The mark that stays is a choice.
  if (atOption() && seen.get(id)?.selected) {
    if (!(await step('ArrowDown'))) await step('ArrowUp')
    if (seen.get(id)?.selected) return alreadyChosen(label)
    await walk(atOption)
  }
  if (!atOption() || now.expanded === 'false') {
    return refusal(
      'not_editable',
      `act select: the list did not stay on "${label}", so nothing was chosen. Snapshot the page to see what it shows.`,
    )
  }
  await press('Enter')
  return {
    ok: true,
    selected: label,
    via: 'widget',
    labels: options.map((option) => option.label),
  }
}
