/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Site recipes: getting faster on sites the agent has used before.
 *
 *   run starts (native or ACP) -> begin(conversation, request text)
 *   each browser call -> observe(): element-level steps, split into
 *                        segments per page and origin
 *   run ends 'completed' -> finish(): clean segments of 2+ steps are saved
 *                           per origin, keyed by the request's keywords
 *   later run, first navigate/snapshot on that origin -> hint(): matching
 *                           recipe ids and their full step lists for the
 *                           model, which may call playbook_replay with
 *                           recipe=<id>
 *
 * Typed text is kept only when it appears word for word in the run's own
 * request (a search term the user asked for); anything else is saved as a
 * placeholder that replay stops at, so the model takes the value from the
 * new request or asks the user. Replay also stops before a step that looks
 * like it submits (send, pay, order, delete, Enter in a form...) and hands
 * that step back to the model.
 *
 * Unlike a playbook or scheduled recording, one step the cache cannot
 * express does not end everything: it taints only the segment it happened
 * in (that page on that origin), and a later navigation starts a clean one.
 * Recording state is in memory and keyed by conversation; a stopped or
 * failed run saves nothing.
 */

import {
  type CachedAction,
  describeAction,
  TARGETED_KINDS,
} from '@roo/browser-mcp/action-cache/cached-action'
import type { LocatorBundle } from '@roo/browser-mcp/action-cache/locator'
import { logger } from '../logger'
import { redactSecrets } from '../memory/credential-guard'
import {
  isSensitiveFieldLabel,
  normalizeToolName,
} from '../playbooks/playbook-recorder'
import {
  actionsFromCall,
  type ObservedCall,
  redactCachedAction,
} from './action-cache-recorder'
import {
  dbSiteRecipeStore,
  type SiteRecipe,
  type SiteRecipeStore,
} from './site-recipe-store'

/** A segment needs at least this many steps to be worth replaying. */
export const MIN_RECIPE_STEPS = 2
/** Longer segments are not kept: they are rarely repeated as a whole. */
export const MAX_RECIPE_STEPS = 40
/** Recipes offered in one hint. */
const MAX_HINTED_RECIPES = 3
const MAX_KEYWORDS = 16
const MAX_TRACKED_CONVERSATIONS = 500
/** Closed segments kept per run; older ones are dropped. */
const MAX_SEGMENTS_PER_RUN = 20
/** Characters of one step in a hint; the whole step list is shown. */
const MAX_STEP_CHARS = 160
/** Tools whose result is the first look at a page: they carry the hint. */
const HINT_TOOLS = new Set(['navigate', 'snapshot', 'tabs'])
/** Tools that change nothing a recipe depends on, even without readOnlyHint. */
const HARMLESS_TOOLS = new Set([
  'crawl',
  'performance',
  'downloads',
  'download',
  'tab_groups',
  'windows',
  'site_permissions',
  'playbook_list',
  'playbook_save',
  'site_notes',
])

const STOP_WORDS = new Set(
  `a an the and or but of to in on at by for from with into onto over about
  as is are was were be been am it its this that these those there here
  i me my mine we our you your he she they them their his her
  can could would should will shall may might must do does did done
  please pls thanks thank hey hi hello just also then now again some any all
  want wants need needs like help make sure get got let lets go going use
  using what which who whom whose when where why how if so not no yes ok okay
  site website page tab browser web www com http https`.split(/\s+/),
)

/**
 * The request's keywords: lower-case words without stop words, secrets or
 * long digit runs (codes, card and phone numbers), lightly singularised,
 * deduplicated and sorted. This is all a recipe keeps of the request.
 */
export function requestKeywords(text: string): string[] {
  const words = redactSecrets(text)
    .replace(/https?:\/\/\S+/gi, ' ')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
  const out = new Set<string>()
  for (const raw of words) {
    if (raw.length < 3 || STOP_WORDS.has(raw)) continue
    if (/\d{4,}/.test(raw) || raw.includes('redacted')) continue
    const word =
      raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss')
        ? raw.slice(0, -1)
        : raw
    out.add(word)
    if (out.size >= MAX_KEYWORDS) break
  }
  return [...out].sort()
}

export function requestKey(keywords: readonly string[]): string {
  return keywords.join(' ')
}

/**
 * How well a recipe's keywords match a request's, 0..1 (Jaccard), or 0
 * when they do not match: they must share at least two keywords (one when
 * either side has only one) covering half of the shorter list.
 */
export function matchScore(
  recipe: readonly string[],
  request: readonly string[],
): number {
  if (recipe.length === 0 || request.length === 0) return 0
  const wanted = new Set(request)
  const shared = recipe.filter((word) => wanted.has(word)).length
  const shorter = Math.min(recipe.length, request.length)
  if (shared < Math.min(2, shorter) || shared / shorter < 0.5) return 0
  return shared / (recipe.length + request.length - shared)
}

/** The origin of a URL or URL pattern, or undefined for non-web pages. */
export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined
    }
    return parsed.origin
  } catch {
    return undefined
  }
}

/** Digits-only values of 4+ digits: one-time codes, PINs, card numbers. */
function looksLikeCode(value: string): boolean {
  const digits = value.replace(/\D/g, '')
  return digits.length >= 4 && /^[\d\s().+-]+$/.test(value.trim())
}

/**
 * The credential guard for a recipe step: everything redactCachedAction
 * removes, plus digit codes typed anywhere, and text typed (with no target
 * of its own) right after focusing a sensitive field.
 */
export function redactRecipeAction(
  action: CachedAction,
  previousTarget?: LocatorBundle,
): CachedAction {
  const out = redactCachedAction(action)
  if (out.secret || typeof out.value !== 'string') return out
  const afterSensitive =
    out.kind === 'type' &&
    previousTarget !== undefined &&
    (previousTarget.sensitive === true ||
      isSensitiveFieldLabel(previousTarget.name))
  if (afterSensitive || (out.kind !== 'select' && looksLikeCode(out.value))) {
    return { ...out, value: null, secret: true }
  }
  return out
}

interface Segment {
  origin: string
  actions: CachedAction[]
  /** A step the cache cannot replay happened here; the segment is dropped. */
  tainted: boolean
  lastTarget?: LocatorBundle
}

interface RunState {
  keywords: string[]
  /** The request, secrets redacted, normalised for value matching. */
  requestText: string
  /** The open segment per page id (-1 when a call names no page). */
  open: Map<number, Segment>
  closed: Segment[]
  /** Origins already given a hint (or found to have none) in this run. */
  hinted: Set<string>
}

function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True when `value` appears as whole words in the (normalised) request text:
 * the user asked for exactly this text, so a recipe may keep it.
 */
export function valueInRequest(value: string, requestText: string): boolean {
  const wanted = normalizeForMatch(value)
  if (!wanted || !requestText) return false
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(wanted)}(?![\\p{L}\\p{N}])`,
    'u',
  ).test(requestText)
}

/**
 * What a recipe keeps of a step: typed text (fill/type) only when the run's
 * request contains it word for word; otherwise a placeholder (no value) that
 * replay stops at, so the value is taken from the new request or the user.
 */
export function recipeStepFor(
  action: CachedAction,
  requestText: string,
): CachedAction {
  if (action.kind !== 'fill' && action.kind !== 'type') return action
  if (typeof action.value !== 'string') return action
  if (valueInRequest(action.value, requestText)) return action
  return { ...action, value: null }
}

/** A typed step whose text a recipe does not hold (and is not a secret). */
export function needsTypedValue(action: CachedAction): boolean {
  return (
    (action.kind === 'fill' || action.kind === 'type') &&
    !action.secret &&
    typeof action.value !== 'string'
  )
}

/**
 * What a button that sends, buys, deletes or signs up says, per language.
 * Better one too many: replay then stops early and the model takes that step.
 */
const SUBMIT_WORDS = [
  // English
  'send|submit|post|repost|tweet|publish|reply|comment|share|transfer|donate',
  'pay|buy|order|purchase|checkout|check out|book|reserve|place bid',
  'complete (?:booking|reservation|order|purchase|payment)',
  'confirm|register|sign[ -]?up|create account|subscribe|unsubscribe',
  'cancel subscription|delete|remove|discard|(?:move to|empty) trash',
  // Spanish, Portuguese
  'enviar|publicar|responder|comentar|compartir|compartilhar|partilhar|postar',
  'comprar|pagar|realizar pedido|hacer pedido|tramitar pedido|fazer pedido',
  'finalizar (?:compra|pedido)|reservar|donar|doar|transferir|confirmar',
  'registrarse|regístrate|cadastrar|suscribirse|suscribirme|inscrever-se',
  'assinar|eliminar|borrar|excluir|apagar|remover|descartar',
  // French
  'envoyer|publier|poster|répondre|commenter|partager|acheter|payer',
  "commander|valider|réserver|confirmer|s'inscrire|s'abonner|se désabonner",
  'supprimer|faire un don',
  // German
  'senden|absenden|abschicken|verschicken|posten|veröffentlichen|antworten',
  'kommentieren|teilen|kaufen|bezahlen|zahlen|bestellen|buchen|reservieren',
  'spenden|überweisen|bestätigen|registrieren|abonnieren|kündigen|löschen',
  'entfernen|verwerfen',
  // Italian
  'invia|pubblica|rispondi|commenta|condividi|acquista|compra|paga',
  'ordina ora|effettua ordine|prenota|dona|conferma|registrati|iscriviti',
  'abbonati|elimina|rimuovi',
  // Dutch
  'verzenden|versturen|verstuur|plaatsen|beantwoorden|delen|kopen|betalen',
  'reserveren|boeken|bevestigen|registreren|abonneren|verwijderen',
  // Swedish, Danish, Norwegian
  'skicka|publicera|svara|svar|köp|køb|kjøp|betala|betal|beställ|bestil',
  'bestill|boka|bekräfta|bekræft|bekreft|radera|ta bort|slet|slett',
  // Polish, Czech
  'wyślij|opublikuj|odpowiedz|udostępnij|kup|kupuję|zapłać|zamów|zamawiam',
  'zarezerwuj|potwierdź|zarejestruj się|subskrybuj|usuń',
  'odeslat|odpovědět|koupit|zaplatit|objednat|potvrdit|smazat|odstranit',
  // Turkish, Indonesian, Vietnamese
  'gönder|yayınla|yanıtla|paylaş|satın al|öde|sipariş ver|onayla|sil',
  'kirim|balas|bagikan|beli|bayar|pesan sekarang|konfirmasi|hapus',
  'gửi|đăng|trả lời|mua|mua ngay|thanh toán|đặt hàng|xác nhận|xóa|xoá',
  // Russian, Ukrainian
  'отправить|опубликовать|ответить|поделиться|купить|оплатить|заказать',
  'оформить заказ|забронировать|подтвердить|зарегистрироваться|подписаться',
  'отписаться|удалить|надіслати|відправити|опублікувати|відповісти|купити',
  'сплатити|замовити|підтвердити|видалити',
  // Arabic, Hebrew, Hindi
  'إرسال|ارسال|نشر|رد|شراء|اشتر الآن|دفع|ادفع|طلب|حجز|تأكيد|اشتراك|حذف',
  'שלח|שליחה|פרסם|השב|קנה|קנה עכשיו|שלם|תשלום|הזמן|אישור|מחק|מחיקה',
  'भेजें|पोस्ट करें|जवाब दें|खरीदें|अभी खरीदें|भुगतान करें|पुष्टि करें|हटाएं',
].join('|')
/** Languages written without spaces, or with endings: found anywhere. */
const SUBMIT_PARTS = [
  '送信|投稿|返信|購入|買う|注文|支払|予約|確定|登録|申し込|削除|振込',
  '发送|發送|提交|发布|發佈|發布|发表|發表|回复|回覆|购买|購買|付款|支付',
  '下单|下單|预订|預訂|确认|確認|注册|註冊|订阅|訂閱|转账|轉帳|删除|刪除',
  '보내기|전송|게시|답장|답글|구매|결제|주문|예약|송금|확인|가입|구독|삭제',
  'ส่ง|โพสต์|ตอบกลับ|ซื้อ|ชำระเงิน|จอง|ยืนยัน|ลบ',
].join('|')
const SUBMIT_NAME = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${SUBMIT_WORDS})(?![\\p{L}\\p{N}])|${SUBMIT_PARTS}`,
  'iu',
)
const SUBMIT_ROLES = new Set(['button', 'link', 'menuitem'])
const SUBMIT_TAGS = new Set(['button', 'a', 'input'])

/**
 * Text that may take several lines itself (a textarea or rich-text editor):
 * a line break there is content, not a submit.
 */
function isMultilineTarget(locator: LocatorBundle | undefined): boolean {
  if (!locator) return false
  const tag = locator.tag?.toLowerCase() ?? ''
  return (
    tag === 'textarea' ||
    (tag !== 'input' && locator.role.toLowerCase() === 'textbox')
  )
}

/**
 * A step that would send, pay, order, delete or otherwise submit: a click or
 * key press on a button or link whose name says so or that has no name, or
 * pressing Enter (which submits the form it is typed in), also as a line end
 * in typed text outside a field that takes several lines. Site recipe replay
 * never performs one.
 */
export function isSubmitLikeStep(
  action: CachedAction,
  previous?: CachedAction,
): boolean {
  if (
    action.kind === 'press' &&
    /(^|\+)(enter|return|numpadenter)$/i.test(action.key ?? '')
  ) {
    return true
  }
  // Typing presses Enter for every line end; filling only does in fields that
  // take text without line handling, so a multi-line field is not a submit.
  if (action.kind === 'type' || action.kind === 'fill') {
    if (!/[\r\n]/.test(action.value ?? '')) return false
    const locator =
      action.kind === 'fill'
        ? action.locator
        : (action.locator ??
          (previous?.kind === 'focus' && previous.forKeys
            ? previous.locator
            : undefined))
    return !isMultilineTarget(locator)
  }
  if (action.kind !== 'click' && action.kind !== 'press') return false
  const locator = action.locator
  if (!locator) return false
  const role = locator.role.toLowerCase()
  const tag = locator.tag?.toLowerCase() ?? ''
  if (!SUBMIT_ROLES.has(role) && !SUBMIT_TAGS.has(tag)) return false
  // Only an icon: it could be the one that sends.
  const says = `${locator.name}${locator.text ?? ''}`
  if (SUBMIT_ROLES.has(role) && !/[\p{L}\p{N}]/u.test(says)) return true
  return saysSubmit(locator)
}

/** The target's name or text says that it sends, buys, deletes or signs up. */
export function saysSubmit(
  locator: Pick<LocatorBundle, 'name' | 'text'> | undefined,
): boolean {
  const name = `${locator?.name ?? ''} ${locator?.text ?? ''}`
  return SUBMIT_NAME.test(name.normalize('NFKC').replace(/’/g, "'"))
}

/** One step as a person reads it, with a placeholder for text not kept. */
export function describeRecipeStep(action: CachedAction): string {
  return describeAction(
    needsTypedValue(action) ? { ...action, value: '[value needed]' } : action,
  )
}

/** A segment the run produced that is worth saving. */
export interface RecipeCandidate {
  origin: string
  actions: CachedAction[]
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** The page a call acted on; tabs(new) reports it in its result. */
export function pageOfCall(call: ObservedCall): number | undefined {
  if (typeof call.args.page === 'number') return call.args.page
  const page = asRecord(call.structured).page
  if (typeof page === 'number') return page
  const pageId = asRecord(page).pageId
  return typeof pageId === 'number' ? pageId : undefined
}

/** Segments worth saving: clean, long enough, with element-level steps. */
export function recipeCandidates(
  segments: readonly Segment[],
): RecipeCandidate[] {
  const best = new Map<string, RecipeCandidate>()
  for (const segment of segments) {
    if (segment.tainted) continue
    const { actions } = segment
    if (actions.length < MIN_RECIPE_STEPS) continue
    if (actions.length > MAX_RECIPE_STEPS) continue
    if (!actions.some((action) => TARGETED_KINDS.has(action.kind))) continue
    // One recipe per site per run: the longest clean segment wins.
    const previous = best.get(segment.origin)
    if (!previous || previous.actions.length < actions.length) {
      best.set(segment.origin, { origin: segment.origin, actions })
    }
  }
  return [...best.values()]
}

/**
 * Every step, numbered, one per line, each bounded on its own (a long step
 * is cut, the list never is). Steps replay will not perform are marked.
 */
export function summarizeSteps(
  actions: readonly CachedAction[],
  maxStepChars = MAX_STEP_CHARS,
): string {
  return actions
    .map((action, index) => {
      const text = describeRecipeStep(action)
      const step =
        text.length > maxStepChars
          ? `${text.slice(0, maxStepChars - 1)}…`
          : text
      const note = isSubmitLikeStep(action, actions[index - 1])
        ? ' (submits: replay stops before it)'
        : ''
      return `${index + 1}. ${step}${note}`
    })
    .join('\n')
}

/** A matching recipe and its saved steps, for the hint. */
export interface HintedRecipe {
  recipe: SiteRecipe
  steps: readonly CachedAction[]
}

/** The text appended to a tool result to offer matching recipes. */
export function formatRecipeHint(
  origin: string,
  recipes: readonly HintedRecipe[],
): string {
  const lines = [
    `[site recipes] Steps that finished a similar request on ${origin} before:`,
  ]
  for (const { recipe, steps } of recipes) {
    lines.push(`- recipe "${recipe.id}" (${recipe.stepCount} steps):`)
    const list = steps.length > 0 ? summarizeSteps(steps) : recipe.summary
    for (const line of list.split('\n')) lines.push(`    ${line}`)
  }
  lines.push(
    'If one fits this request, call playbook_replay with recipe=<id> and this page to repeat it without re-planning. It checks every target and stops at the first step that no longer matches, at a "[value needed]" step (type the value from this request or ask the user), and before any step that submits (send, pay, order, delete, Enter); then do that step only if this request asks for it, and carry on with the normal tools.',
  )
  return lines.join('\n')
}

export class SiteRecipeRecorder {
  private readonly runs = new Map<string, RunState>()

  constructor(private readonly store: SiteRecipeStore = dbSiteRecipeStore) {}

  /** Starts recording an ordinary chat run for its request. */
  begin(conversationId: string, requestText: string): void {
    this.runs.delete(conversationId)
    this.runs.set(conversationId, {
      keywords: requestKeywords(requestText),
      requestText: normalizeForMatch(redactSecrets(requestText)),
      open: new Map(),
      closed: [],
      hinted: new Set(),
    })
    while (this.runs.size > MAX_TRACKED_CONVERSATIONS) {
      const oldest = this.runs.keys().next().value
      if (oldest === undefined) break
      this.runs.delete(oldest)
    }
  }

  isActive(conversationId: string | undefined): boolean {
    return conversationId !== undefined && this.runs.has(conversationId)
  }

  forget(conversationId: string): void {
    this.runs.delete(conversationId)
  }

  /** Feeds one finished browser call into the run's segments. */
  observe(conversationId: string, call: ObservedCall): void {
    const run = this.runs.get(conversationId)
    if (!run || call.isError) return
    const name = normalizeToolName(call.toolName)
    const page = pageOfCall(call) ?? -1

    if (name === 'playbook_replay') {
      // Replay drove the page itself; what follows depends on steps this
      // segment does not hold.
      this.taint(run, page)
      return
    }
    if (name !== 'navigate' && name !== 'act' && name !== 'tabs') {
      if (
        !call.readOnly &&
        !HARMLESS_TOOLS.has(name) &&
        pageOfCall(call) !== undefined
      ) {
        this.taint(run, page)
      }
      return
    }
    const actions = actionsFromCall(call)
    if (actions === null) {
      this.taint(run, page)
      return
    }
    for (const action of actions) this.append(run, page, action)
  }

  private taint(run: RunState, page: number): void {
    const segment = run.open.get(page)
    if (segment) segment.tainted = true
    else run.open.set(page, { origin: '', actions: [], tainted: true })
  }

  private close(run: RunState, page: number): void {
    const segment = run.open.get(page)
    run.open.delete(page)
    if (!segment || segment.tainted || segment.actions.length === 0) return
    run.closed.push(segment)
    if (run.closed.length > MAX_SEGMENTS_PER_RUN) run.closed.shift()
  }

  private append(run: RunState, page: number, action: CachedAction): void {
    const current = run.open.get(page)
    if (action.kind === 'navigate') {
      const origin = originOf(action.url)
      // A navigation to a URL is a known starting state: it continues a
      // clean segment on the same site, and otherwise starts a new one.
      if (
        current &&
        !current.tainted &&
        origin !== undefined &&
        current.origin === origin
      ) {
        this.push(run, current, action)
        return
      }
      this.close(run, page)
      run.open.set(page, {
        origin: origin ?? '',
        actions: [],
        tainted: origin === undefined,
      })
      const fresh = run.open.get(page)
      if (fresh && !fresh.tainted) this.push(run, fresh, action)
      return
    }
    const origin = action.locator
      ? originOf(action.locator.urlPattern)
      : current?.origin || undefined
    if (origin === undefined) {
      this.taint(run, page)
      return
    }
    // After a step the cache cannot express, only a navigation (or another
    // site) gives a known state again.
    if (current?.tainted && (!current.origin || current.origin === origin)) {
      return
    }
    if (!current || current.origin !== origin) {
      // A click that led to another site: that site's steps start here.
      this.close(run, page)
      run.open.set(page, { origin, actions: [], tainted: false })
    }
    const segment = run.open.get(page)
    if (segment && !segment.tainted) this.push(run, segment, action)
  }

  private push(run: RunState, segment: Segment, action: CachedAction): void {
    segment.actions.push(
      recipeStepFor(
        redactRecipeAction(action, segment.lastTarget),
        run.requestText,
      ),
    )
    if (action.locator) segment.lastTarget = action.locator
    if (segment.actions.length > MAX_RECIPE_STEPS) segment.tainted = true
  }

  /**
   * Ends a run. Only a run that completed saves its clean segments; the
   * run's state is dropped synchronously either way, so a follow-up run can
   * begin at once. Returns the saved recipes.
   */
  async finish(
    conversationId: string,
    completed: boolean,
  ): Promise<SiteRecipe[]> {
    const run = this.runs.get(conversationId)
    this.runs.delete(conversationId)
    if (!run || !completed || run.keywords.length === 0) return []
    for (const page of [...run.open.keys()]) this.close(run, page)
    const saved: SiteRecipe[] = []
    for (const candidate of recipeCandidates(run.closed)) {
      try {
        saved.push(
          await this.store.save({
            origin: candidate.origin,
            requestKey: requestKey(run.keywords),
            summary: summarizeSteps(candidate.actions),
            actions: candidate.actions,
          }),
        )
      } catch (error) {
        logger.warn('Site recipe could not be saved', {
          origin: candidate.origin,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return saved
  }

  /**
   * The hint for a tool result: the first navigate, snapshot or new tab on
   * an origin in this run gets the recipes matching the run's request.
   */
  async hint(
    conversationId: string,
    toolName: string,
    url: string | undefined,
  ): Promise<{ text: string; recipes: SiteRecipe[] } | undefined> {
    const matched = await this.matching(conversationId, toolName, url)
    if (!matched) return undefined
    const hinted: HintedRecipe[] = []
    for (const recipe of matched.recipes) {
      const steps = await this.store.steps(recipe.id).catch(() => [])
      hinted.push({ recipe, steps })
    }
    return {
      text: formatRecipeHint(matched.origin, hinted),
      recipes: matched.recipes,
    }
  }

  private async matching(
    conversationId: string,
    toolName: string,
    url: string | undefined,
  ): Promise<{ origin: string; recipes: SiteRecipe[] } | undefined> {
    const run = this.runs.get(conversationId)
    if (!run || run.keywords.length === 0) return undefined
    if (!HINT_TOOLS.has(normalizeToolName(toolName))) return undefined
    const origin = originOf(url)
    if (!origin || run.hinted.has(origin)) return undefined
    run.hinted.add(origin)
    const recipes = (await this.store.forOrigin(origin))
      .filter((recipe) => recipe.offered)
      .map((recipe) => ({
        recipe,
        score: matchScore(recipe.requestKey.split(' '), run.keywords),
      }))
      .filter((each) => each.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_HINTED_RECIPES)
      .map((each) => each.recipe)
    if (recipes.length === 0) return undefined
    return { origin, recipes }
  }
}

/** The server's one site recorder; chat runs, dispatch and replay share it. */
export const siteRecipeRecorder = new SiteRecipeRecorder()

/** URL the hint is keyed on: the call's reported URL, else the page's. */
export function hintUrl(
  call: ObservedCall,
  pageUrl: (page: number) => string | undefined,
): string | undefined {
  const reported = str(asRecord(call.structured).url)
  if (reported) return reported
  const page = pageOfCall(call)
  return page === undefined ? undefined : pageUrl(page)
}
