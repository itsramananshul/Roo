/**
 * In-page half of `fill_from_document`: reads the form controls on the page.
 *
 * Like extract-page.ts, these functions are serialized with toString() and
 * run through Runtime.evaluate, so they must be self-contained (DOM globals
 * only, no imports or module references). Tests run the same source against
 * a linkedom fixture.
 *
 * The reader returns plain descriptors for the planner plus the matching
 * element list; the tool resolves those elements to backend node ids so the
 * fill goes through the same CDP input path as `act`.
 */

export interface RawFormOption {
  value: string
  label: string
  selected?: boolean
  disabled?: boolean
}

export interface RawFormField {
  kind:
    | 'text'
    | 'textarea'
    | 'select'
    | 'radio'
    | 'checkbox'
    | 'custom-select'
    | 'contenteditable'
  inputType: string
  label: string
  name: string
  htmlId: string
  placeholder: string
  autocomplete: string
  required: boolean
  visible: boolean
  disabled: boolean
  readOnly: boolean
  value: string
  /** Full length of the value when `value` holds only its start. */
  valueLength?: number
  options?: RawFormOption[]
  pattern?: string
  maxLength?: number
  /** Limits of a number box. */
  min?: number
  max?: number
  sensitive?: string
  section: string
  frame: string
  group?: string
  /** Index into `elements` of the control (the first radio for a group). */
  element: number
  /** Radio groups: element index per option, aligned with `options`. */
  optionElements?: number[]
}

export interface FormReadSpec {
  /** Optional CSS selector scoping the read to one form or container. */
  scope?: string
  maxFields: number
}

export interface FormReadResult {
  fields: RawFormField[]
  /** Cross-origin frames the reader could not enter. */
  blockedFrames: number
  /** Visible "Next"/"Continue" control text when the form looks multi-step. */
  nextStep?: string
  error?: string
}

export function readFormInPage(spec: FormReadSpec): FormReadResult & {
  elements: Element[]
} {
  const elements: Element[] = []
  const fields: RawFormField[] = []
  let blockedFrames = 0
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim()
  const clip = (value: string, max = 200) =>
    value.length > max ? `${value.slice(0, max - 1)}…` : value

  /** The value for the plan: long texts are cut, with their full length kept. */
  const setValue = (field: RawFormField, value: string) => {
    field.value = clip(value, 2000)
    if (field.value !== value) field.valueLength = value.length
  }

  const layoutOf = (doc: Document) => {
    const body = doc.body as HTMLElement | null
    if (!body || typeof body.getBoundingClientRect !== 'function') return false
    const rect = body.getBoundingClientRect()
    return rect.width > 0 || rect.height > 0
  }

  const hiddenInline = (raw: string): boolean => {
    const style = raw.replace(/\s+/g, '').toLowerCase()
    if (/display:none|visibility:hidden/.test(style)) return true
    if (/(?:^|;)opacity:0(?:\.0+)?(?:;|$)/.test(style)) return true
    if (
      /(?:^|;)(?:left|top|text-indent|margin-left|margin-top):-\d{3,}(?:\.\d+)?px/.test(
        style,
      )
    )
      return true
    if (/(?:^|;)(?:left|top):\d{4,}(?:\.\d+)?px/.test(style)) return true
    if (/clip:rect\(0(?:px)?,0(?:px)?,0(?:px)?,0(?:px)?\)/.test(style))
      return true
    return (
      /(?:^|;)overflow(?:-[xy])?:hidden/.test(style) &&
      /(?:^|;)(?:height|max-height):0(?:px|em|rem|%)?(?:;|$)/.test(style)
    )
  }

  const hiddenComputed = (style: CSSStyleDeclaration): boolean =>
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    Number.parseFloat(style.opacity || '1') <= 0 ||
    (style.overflow === 'hidden' &&
      style.height !== '' &&
      Number.parseFloat(style.height) === 0) ||
    /^rect\(0(?:px)?, 0(?:px)?, 0(?:px)?, 0(?:px)?\)$/.test(style.clip ?? '')

  const offscreen = (
    element: Element,
    view: Element['ownerDocument']['defaultView'],
  ): boolean => {
    const rects = (element as HTMLElement).getClientRects?.()
    if (rects && rects.length === 0) return true
    const rect = (element as HTMLElement).getBoundingClientRect?.()
    if (!rect) return false
    if (rect.width <= 0 || rect.height <= 0) return true
    const scrollX = view?.scrollX ?? 0
    const scrollY = view?.scrollY ?? 0
    if (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) return true
    const doc = element.ownerDocument
    const width = Math.max(
      doc.documentElement?.scrollWidth ?? 0,
      doc.body?.scrollWidth ?? 0,
      view?.innerWidth ?? 0,
    )
    return width > 0 && rect.left + scrollX >= width
  }

  const isVisible = (element: Element, layout: boolean): boolean => {
    if (element.closest('[hidden],template,[aria-hidden="true"]')) return false
    const view = element.ownerDocument.defaultView
    let node: Element | null = element
    while (node) {
      if (!layout) {
        // Without layout (tests, detached documents) fall back to inline styles.
        if (hiddenInline(node.getAttribute('style') ?? '')) return false
      } else {
        const style = view?.getComputedStyle(node)
        if (style && hiddenComputed(style)) return false
      }
      node = node.parentElement
    }
    return !layout || !offscreen(element, view)
  }

  // Styled checkboxes and radios hide the input and show the label instead.
  const labelVisible = (element: Element, layout: boolean) => {
    const doc = element.ownerDocument
    const label =
      element.closest('label') ??
      (element.id ? doc.querySelector(`label[for="${element.id}"]`) : null)
    return label !== null && isVisible(label, layout)
  }

  /** Text of a label minus the controls inside it (a wrapping label holds the select's options). */
  const labelText = (label: Element): string => {
    const clone = label.cloneNode(true) as Element
    for (const nested of Array.from(
      clone.querySelectorAll(
        'input,select,textarea,option,button,[role="listbox"]',
      ),
    )) {
      nested.remove()
    }
    return squash(clone.textContent)
      .replace(/\s*[*:]\s*$/, '')
      .replace(/^\*\s*/, '')
  }

  const byIdIn = (doc: Document, id: string) => {
    try {
      return doc.getElementById(id)
    } catch {
      return null
    }
  }

  const labelledBy = (element: Element): string => {
    const ids = squash(element.getAttribute('aria-labelledby'))
      .split(' ')
      .filter(Boolean)
    return squash(
      ids
        .map((id) => byIdIn(element.ownerDocument, id))
        .filter((node): node is HTMLElement => Boolean(node))
        .map((node) => labelText(node))
        .join(' '),
    )
  }

  const CONTROLS =
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]),select,textarea,[contenteditable=""],[contenteditable="true"],[role="combobox"],[role="radio"],[role="checkbox"],[role="switch"]'
  const HEADINGS = 'h1,h2,h3,h4,h5,h6,legend,[role="heading"]'
  const holds = (element: Element, selector: string) =>
    element.matches(selector) || element.querySelector(selector) !== null

  /** Whether a text stands over several boxes, so it names none of them. */
  const headsSeveral = (text: Element, heading: boolean): boolean => {
    let count = 0
    let next = text.nextElementSibling
    while (next && !(heading && holds(next, HEADINGS))) {
      if (holds(next, CONTROLS)) {
        // A box with a text of its own is not under this one.
        if (!heading && !next.matches(CONTROLS) && labelText(next)) break
        count += next.matches(CONTROLS)
          ? 1
          : next.querySelectorAll(CONTROLS).length
      } else if (!heading && labelText(next)) break
      next = next.nextElementSibling
    }
    return count > 1
  }

  /** What the text before `element` calls it; '' when it means other boxes. */
  const textAsLabel = (text: Element, element: Element): string => {
    const target = text.getAttribute('for')
    // The label of another box, not of a wrapper around this one.
    if (target && byIdIn(element.ownerDocument, target)?.matches(CONTROLS))
      return ''
    const heading = holds(text, HEADINGS)
    const box = element.matches(CONTROLS)
    return box &&
      (heading || element.hasAttribute('placeholder')) &&
      headsSeveral(text, heading)
      ? ''
      : labelText(text)
  }

  /**
   * Nearest preceding text in the same container, for unlabelled controls and
   * for the container of a radio group.
   */
  const nearbyText = (element: Element): string => {
    let node: Element | null = element
    for (let depth = 0; node && depth < 3; depth++) {
      let sibling = node.previousElementSibling
      while (sibling) {
        // What stands before another control belongs to that one.
        if (holds(sibling, CONTROLS)) return ''
        const text = sibling.matches('input,button,br')
          ? ''
          : labelText(sibling)
        if (text && text.length <= 80) return textAsLabel(sibling, element)
        sibling = sibling.previousElementSibling
      }
      node = node.parentElement
      if (node?.matches('form,fieldset,body')) break
    }
    return ''
  }

  /** A label right behind its box: a floating label, or the text of a radio. */
  const followingLabel = (element: Element): string => {
    const textAfter = (box: Element) => {
      const next = box.nextElementSibling
      return next?.matches('label:not([for]),span') && !holds(next, CONTROLS)
        ? labelText(next)
        : ''
    }
    const parent = element.parentElement
    if (!parent) return ''
    if (element.matches('input[type="radio"],input[type="checkbox"]')) {
      // "o Yes o No" ends with a text, "Yes o No o" with a box.
      const boxes = Array.from(parent.children).filter((child) =>
        child.matches('input[type="radio"],input[type="checkbox"]'),
      )
      return textAfter(boxes[boxes.length - 1]) ? textAfter(element) : ''
    }
    return element.nextElementSibling?.matches('label') &&
      parent.querySelectorAll(CONTROLS).length === 1
      ? textAfter(element)
      : ''
  }

  const labelFor = (element: Element): string => {
    const doc = element.ownerDocument
    const id = element.getAttribute('id')
    const viaLabelledBy = labelledBy(element)
    if (viaLabelledBy) return viaLabelledBy
    if (id) {
      for (const label of Array.from(doc.querySelectorAll('label'))) {
        if (label.getAttribute('for') === id) {
          const text = labelText(label)
          if (text) return text
        }
      }
    }
    const wrapping = element.closest('label')
    if (wrapping) {
      const text = labelText(wrapping)
      if (text) return text
    }
    const aria = squash(element.getAttribute('aria-label'))
    if (aria) return aria
    const title = squash(element.getAttribute('title'))
    if (title) return title
    return followingLabel(element) || nearbyText(element)
  }

  const sectionOf = (element: Element): string => {
    const fieldset = element.closest('fieldset')
    const legend = fieldset?.querySelector('legend')
    if (legend) return labelText(legend)
    const group = element.closest('[role="group"],[role="radiogroup"]')
    if (group) {
      return labelledBy(group) || squash(group.getAttribute('aria-label'))
    }
    return ''
  }

  const requiredOf = (element: Element, label: string) =>
    element.hasAttribute('required') ||
    element.getAttribute('aria-required') === 'true' ||
    /\*\s*$/.test(squash(element.closest('label')?.textContent)) ||
    /\(required\)/i.test(label)

  const sensitiveOf = (element: Element, type: string): string | undefined => {
    if (type === 'password') return 'password'
    if (type === 'file') return 'file'
    const hints =
      `${element.getAttribute('name') ?? ''} ${element.getAttribute('id') ?? ''} ${element.getAttribute('autocomplete') ?? ''}`.toLowerCase()
    if (/\bcc-|card.?num|cvv|cvc|security.?code/.test(hints)) return 'card'
    if (/captcha/.test(hints)) return 'captcha'
    return undefined
  }

  const base = (
    element: Element,
    frame: string,
    layout: boolean,
    kind: RawFormField['kind'],
    type: string,
  ): RawFormField => {
    const label = clip(labelFor(element))
    const input = element as HTMLInputElement
    const maxLength = Number(element.getAttribute('maxlength'))
    const limit = (name: 'min' | 'max') => {
      const text = squash(element.getAttribute(name))
      return (type === 'number' || type === 'range') &&
        text !== '' &&
        Number.isFinite(Number(text))
        ? { [name]: Number(text) }
        : {}
    }
    elements.push(element)
    return {
      kind,
      inputType: type,
      label,
      name: clip(element.getAttribute('name') ?? ''),
      htmlId: clip(element.getAttribute('id') ?? ''),
      placeholder: clip(squash(element.getAttribute('placeholder'))),
      autocomplete: clip(squash(element.getAttribute('autocomplete'))),
      required: requiredOf(element, label),
      visible: isVisible(element, layout),
      disabled:
        Boolean(input.disabled) ||
        element.getAttribute('aria-disabled') === 'true' ||
        Boolean(element.closest('fieldset[disabled]')),
      readOnly:
        Boolean(input.readOnly) ||
        element.getAttribute('aria-readonly') === 'true',
      value: '',
      ...(element.getAttribute('pattern') && {
        pattern: element.getAttribute('pattern') ?? undefined,
      }),
      ...(maxLength > 0 && { maxLength }),
      ...limit('min'),
      ...limit('max'),
      ...(sensitiveOf(element, type) && {
        sensitive: sensitiveOf(element, type),
      }),
      section: clip(sectionOf(element)),
      frame,
      element: elements.length - 1,
    }
  }

  const optionsOfListbox = (listbox: Element | null): RawFormOption[] =>
    listbox
      ? Array.from(listbox.querySelectorAll('[role="option"]'))
          .slice(0, 500)
          .map((option) => ({
            value: squash(
              option.getAttribute('data-value') ??
                option.getAttribute('value') ??
                option.textContent,
            ),
            label: clip(squash(option.textContent)),
            ...(option.getAttribute('aria-selected') === 'true' && {
              selected: true,
            }),
            ...(option.getAttribute('aria-disabled') === 'true' && {
              disabled: true,
            }),
          }))
      : []

  const radioGroups = new Map<string, RawFormField>()
  const roleRadioGroups = new Map<Element, RawFormField>()
  const radioForms = new Map<Element, number>()
  /** Browsers group radios by form owner and name, not by name alone. */
  const radioFormKey = (element: Element): string => {
    const form = (element as HTMLInputElement).form ?? element.closest('form')
    if (!form) return ''
    let id = radioForms.get(form)
    if (id === undefined) {
      id = radioForms.size + 1
      radioForms.set(form, id)
    }
    return `@${id}`
  }
  const checkboxNames = new Map<string, number>()

  /** Adds one option to a radio group, creating the group on its first radio. */
  const addRadioOption = (
    groups: Map<string | Element, RawFormField>,
    key: string | Element,
    element: Element,
    frame: string,
    layout: boolean,
    groupLabel: () => string,
    option: RawFormOption,
  ) => {
    let group = groups.get(key)
    if (!group) {
      group = base(element, frame, layout, 'radio', 'radio')
      group.label = clip(groupLabel() || group.label || group.name)
      group.options = []
      group.optionElements = []
      group.value = ''
      group.visible = false
      groups.set(key, group)
      fields.push(group)
    } else {
      elements.push(element)
    }
    group.options?.push(option)
    group.optionElements?.push(elements.length - 1)
    if (option.selected) group.value = option.value
    if (isVisible(element, layout) || labelVisible(element, layout))
      group.visible = true
    if (element.hasAttribute('required')) group.required = true
  }

  const readFrame = (element: Element) => {
    let inner: Document | null = null
    try {
      inner = (element as HTMLIFrameElement).contentDocument
    } catch {
      inner = null
    }
    if (inner?.body) {
      const src =
        element.getAttribute('src') ?? element.getAttribute('title') ?? 'iframe'
      readDocument(inner, src.slice(0, 120), inner)
    } else if (element.getAttribute('src')) {
      blockedFrames += 1
    }
  }

  const readRadio = (element: Element, frame: string, layout: boolean) => {
    const input = element as HTMLInputElement
    const name = element.getAttribute('name') ?? `#${fields.length}`
    const optionLabel = labelFor(element)
    addRadioOption(
      radioGroups as Map<string | Element, RawFormField>,
      `${frame}|${radioFormKey(element)}|${name}`,
      element,
      frame,
      layout,
      () =>
        sectionOf(element) ||
        nearbyText(element.closest('div,p,li,td,fieldset') ?? element),
      {
        // Without a value attribute every radio reports "on".
        value:
          (element.hasAttribute('value') ? input.value : optionLabel) ||
          optionLabel ||
          input.value,
        label: clip(optionLabel || input.value),
        ...(input.checked && { selected: true }),
        ...(input.disabled && { disabled: true }),
      },
    )
  }

  // Styled checkboxes hide the input and show the label instead.
  const readCheckbox = (element: Element, frame: string, layout: boolean) => {
    const field = base(element, frame, layout, 'checkbox', 'checkbox')
    field.value = String(Boolean((element as HTMLInputElement).checked))
    const name = element.getAttribute('name') ?? ''
    if (name && (checkboxNames.get(`${frame}|${name}`) ?? 0) > 1) {
      field.group = clip(sectionOf(element) || name)
    }
    if (!field.visible && labelVisible(element, layout)) field.visible = true
    fields.push(field)
  }

  const readInput = (
    element: Element,
    doc: Document,
    frame: string,
    layout: boolean,
  ) => {
    const type = (element.getAttribute('type') ?? 'text').toLowerCase()
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) return
    if (type === 'radio') return readRadio(element, frame, layout)
    if (type === 'checkbox') return readCheckbox(element, frame, layout)
    // An <input role=combobox> is an autocomplete text box: typed into.
    const field = base(element, frame, layout, 'text', type)
    setValue(field, (element as HTMLInputElement).value ?? '')
    fields.push(field)
  }

  const readSelect = (element: Element, frame: string, layout: boolean) => {
    const select = element as HTMLSelectElement
    const field = base(
      element,
      frame,
      layout,
      'select',
      select.multiple || element.hasAttribute('multiple')
        ? 'select-multiple'
        : 'select',
    )
    const options = Array.from(select.querySelectorAll('option')).slice(0, 1000)
    field.options = options.map((option) => ({
      value: option.getAttribute('value') ?? squash(option.textContent),
      label: clip(squash(option.textContent)),
      ...(option.selected && { selected: true }),
      ...(option.disabled && { disabled: true }),
    }))
    const chosen = options.find((option) => option.selected)
    field.value = chosen ? chosen.value : (select.value ?? '')
    fields.push(field)
  }

  const readRoleControl = (
    element: Element,
    doc: Document,
    frame: string,
    layout: boolean,
  ) => {
    const role = element.getAttribute('role')
    if (role === 'radio') {
      const container =
        element.closest('[role="radiogroup"]') ??
        element.parentElement ??
        element
      const text =
        squash(element.textContent) ||
        squash(element.getAttribute('aria-label'))
      const checked = element.getAttribute('aria-checked') === 'true'
      addRadioOption(
        roleRadioGroups as Map<string | Element, RawFormField>,
        container,
        element,
        frame,
        layout,
        () =>
          labelledBy(container) ||
          squash(container.getAttribute('aria-label')) ||
          nearbyText(container),
        {
          value: element.getAttribute('data-value') ?? text,
          label: clip(text),
          ...(checked && { selected: true }),
        },
      )
      return
    }
    if (role === 'checkbox' || role === 'switch') {
      const field = base(element, frame, layout, 'checkbox', role)
      if (!field.label) field.label = clip(squash(element.textContent))
      field.value = String(element.getAttribute('aria-checked') === 'true')
      fields.push(field)
      return
    }
    if (
      role === 'combobox' ||
      element.getAttribute('aria-haspopup') === 'listbox'
    ) {
      const field = base(element, frame, layout, 'custom-select', 'combobox')
      const controlsId =
        element.getAttribute('aria-controls') ??
        element.getAttribute('aria-owns')
      field.options = optionsOfListbox(
        controlsId ? byIdIn(doc, controlsId) : null,
      )
      const selected = field.options.find((option) => option.selected)
      field.value =
        selected?.value ??
        clip(
          squash(element.textContent) ||
            squash(element.getAttribute('aria-valuetext')),
        )
      fields.push(field)
      return
    }
    if (element.getAttribute('contenteditable') !== null) {
      if (
        element.parentElement?.closest(
          '[contenteditable=""],[contenteditable="true"]',
        )
      ) {
        return
      }
      const field = base(
        element,
        frame,
        layout,
        'contenteditable',
        'contenteditable',
      )
      setValue(field, squash(element.textContent))
      fields.push(field)
    }
  }

  const readDocument = (doc: Document, frame: string, root: ParentNode) => {
    const layout = layoutOf(doc)
    for (const box of Array.from(
      root.querySelectorAll('input[type="checkbox"][name]'),
    )) {
      const key = `${frame}|${box.getAttribute('name') ?? ''}`
      checkboxNames.set(key, (checkboxNames.get(key) ?? 0) + 1)
    }
    const controls = Array.from(
      root.querySelectorAll(
        'input,select,textarea,[contenteditable=""],[contenteditable="true"],[role="combobox"],[aria-haspopup="listbox"],[role="radio"],[role="checkbox"],[role="switch"],iframe',
      ),
    )
    for (const element of controls) {
      if (fields.length >= spec.maxFields) return
      const tag = element.tagName.toLowerCase()
      if (tag === 'iframe') readFrame(element)
      else if (tag === 'input') readInput(element, doc, frame, layout)
      else if (tag === 'select') readSelect(element, frame, layout)
      else if (tag === 'textarea') {
        const field = base(element, frame, layout, 'textarea', 'textarea')
        setValue(field, (element as HTMLTextAreaElement).value ?? '')
        fields.push(field)
      } else readRoleControl(element, doc, frame, layout)
    }
  }

  let root: ParentNode = document
  if (spec.scope) {
    let scoped: Element | null = null
    try {
      scoped = document.querySelector(spec.scope)
    } catch {
      return {
        fields: [],
        elements: [],
        blockedFrames: 0,
        error: `Invalid scope selector: ${spec.scope}`,
      }
    }
    if (!scoped) {
      return {
        fields: [],
        elements: [],
        blockedFrames: 0,
        error: `No element matches scope ${spec.scope}`,
      }
    }
    root = scoped
  }
  readDocument(document, 'main', root)

  let nextStep: string | undefined
  const hiddenCount = fields.filter((field) => !field.visible).length
  if (hiddenCount > 0) {
    const layout = layoutOf(document)
    for (const button of Array.from(
      document.querySelectorAll(
        'button,input[type="button"],input[type="submit"],a[role="button"],[role="button"]',
      ),
    )) {
      const text =
        squash(button.textContent) ||
        squash(button.getAttribute('value')) ||
        squash(button.getAttribute('aria-label'))
      if (
        /^(next|continue|next step|weiter|suivant|siguiente)\b/i.test(text) &&
        isVisible(button, layout)
      ) {
        nextStep = text.slice(0, 60)
        break
      }
    }
  }
  return { fields, elements, blockedFrames, ...(nextStep && { nextStep }) }
}

/**
 * Wraps readFormInPage for CDP: the descriptors travel as JSON while the
 * element array stays a remote object the tool can resolve to backend nodes.
 */
export function readFormForCdp(
  read: typeof readFormInPage,
  spec: FormReadSpec,
): { json: string; elements: Element[] } {
  const { elements, ...rest } = read(spec)
  return { json: JSON.stringify(rest), elements }
}

/**
 * Sets a value the way a user edit would surface it to frameworks: through
 * the prototype's native setter, then input + change events. Used for date,
 * time, color and range inputs, where typed keys depend on the locale.
 */
export function setNativeValueInPage(
  this: HTMLInputElement,
  value: string,
): string {
  const proto = Object.getPrototypeOf(this)
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
  if (descriptor?.set) descriptor.set.call(this, value)
  else this.value = value
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return this.value
}

/**
 * Selects a native <select> option by value, firing input + change like a
 * user pick. When several options share the value, the label picked tells
 * them apart ("Canada (+1)" and "United States (+1)" both have value "+1").
 */
export function selectValueInPage(
  this: HTMLSelectElement,
  value: string,
  label?: string,
): string | null {
  const options = Array.from(this.options)
  const matches = options
    .map((option) => ({ option, index: options.indexOf(option) }))
    .filter(({ option }) => option.value === value)
  const squash = (text: string | null | undefined) =>
    (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  const wanted = squash(label)
  let labelled =
    wanted === ''
      ? undefined
      : matches.find(
          ({ option }) =>
            squash(option.label) === wanted ||
            squash(option.textContent) === wanted,
        )
  if (!labelled && wanted !== '') {
    // A long label was cut in the plan with an ellipsis; match its start.
    const prefix = wanted.replace(/(?:…|\.\.\.)$/u, '')
    if (prefix !== '' && prefix !== wanted) {
      const near = matches.filter(
        ({ option }) =>
          squash(option.label).startsWith(prefix) ||
          squash(option.textContent).startsWith(prefix),
      )
      if (near.length === 1) labelled = near[0]
    }
  }
  const picked = labelled ?? matches[0]
  if (!picked) return null
  this.selectedIndex = picked.index
  // Selecting an option deselects the rest of a single select.
  picked.option.selected = true
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return picked.option.value
}

/** Selects options in a multiple select, keeping those already selected. */
export function selectValuesInPage(
  this: HTMLSelectElement,
  values: string[],
): string[] | null {
  const options = Array.from(this.options)
  const chosen = values.map((value) =>
    options.find((option) => option.value === value),
  )
  if (chosen.some((option) => option === undefined)) return null
  for (const option of chosen) if (option) option.selected = true
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return chosen.map((option) => option?.value ?? '')
}

/**
 * Whether an option's text is the wanted choice with more words after it:
 * "10 people" for "10", but not "100", "10,000", "10-20" or "1.5" for "1",
 * and not "C#" for "C" or "Nigeria" for "Niger". Self-contained: it also runs
 * in the page.
 */
export function startsWithChoice(text: string, wanted: string): boolean {
  const plain = (value: string) =>
    value.replace(/\s+/g, ' ').replace(/−/g, '-').trim().toLowerCase()
  const label = plain(text)
  const start = plain(wanted)
  if (!start || !label.startsWith(start)) return false
  const next = label.slice(start.length)
  if (/\d$/.test(start)) {
    // More digits, a decimal, a time, a date, a range, or a multiplier.
    if (/^\d|^[.,:/'’]\d|^ \d{3}(?!\d)/.test(next)) return false
    if (
      /^\s?(?:[-–—~〜～]|(?:to|or|and|through|bis|oder|und)\b)\s?\d/.test(next)
    )
      return false
    if (
      /^\s?(?:thousand|million|billion|tausend|mio|mrd|lakh|crore)\b/.test(next)
    )
      return false
    if (/^\s?[百千万萬億亿兆백천만억]/.test(next)) return false
    if (/^(?:st|nd|rd|th)\b/.test(next)) return true
    // "3日": other scripts write the unit without a space.
    return !/^\p{Script=Latin}/u.test(next)
  }
  if (!/[\p{L}\p{M}\p{N}]$/u.test(start)) return !/^[+#*-]/.test(next)
  if (/^(?:['’]?s)(?![\p{L}\p{N}])/u.test(next)) return true
  return !/^[\p{L}\p{M}\p{N}+#*-]|^[.'’]\p{L}/u.test(next)
}

/**
 * After a custom dropdown opens: the visible option whose text matches,
 * preferring the listbox the trigger controls. Exact text beats an option
 * that only starts with it, which must be the only such option.
 * `startsWith` is startsWithChoice, handed in because this runs in the page.
 */
export function findOptionInPage(
  this: Element,
  text: string,
  startsWith: typeof startsWithChoice,
): Element | null {
  const squash = (value: string | null | undefined) =>
    (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  const wanted = squash(text)
  const doc = this.ownerDocument
  const controls =
    this.getAttribute('aria-controls') ?? this.getAttribute('aria-owns')
  const scope = (controls && doc.getElementById(controls)) || doc
  const options = Array.from(scope.querySelectorAll('[role="option"]')).filter(
    (option) => {
      const rects = (option as HTMLElement).getClientRects?.()
      return !rects || rects.length > 0
    },
  )
  const textOf = (option: Element) => squash(option.textContent)
  const exact =
    options.find((option) => textOf(option) === wanted) ??
    options.find(
      (option) =>
        squash(option.getAttribute('data-value')) === wanted &&
        // A number may be a mere position in the list ("3" for "2 people").
        !(/^\d+$/.test(wanted) && /\d/.test(textOf(option))),
    )
  if (exact) return exact
  const near = options.filter((option) => startsWith(textOf(option), wanted))
  return new Set(near.map(textOf)).size === 1 ? near[0] : null
}

/**
 * findOptionInPage with its helper, as one function CDP can call. With `whole`
 * an option that only starts with the text does not count.
 */
export const FIND_OPTION_SOURCE = `function(text,whole){return (${findOptionInPage.toString()}).call(this,text,whole?()=>false:(${startsWithChoice.toString()}))}`
