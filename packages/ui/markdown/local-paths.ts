/**
 * Local filesystem path detection for markdown preprocessing.
 *
 * Agents report where they put a deliverable by writing the path as plain
 * text ("写入 /Volumes/协作空间/项目/模块/报告.pdf"). Nothing in that sentence
 * marks it as a path, and asking agents to emit a special syntax instead would
 * put the burden on every model in the fleet and break the moment one of them
 * forgets. So detection happens here, on the reader's side: the renderer finds
 * the path in the prose and turns it into an affordance that opens the folder.
 *
 * Bare paths use recognizable filesystem roots so that app routes stay web
 * links. Inline code and Markdown destinations can delimit paths with spaces.
 * A file URL explicitly identifies an absolute path at any root.
 */

import type { Parent, Root } from 'mdast'
import {
  findCodeRanges,
  findHtmlTagRanges,
  findMarkdownLinkRanges,
  isInsideCode,
  rangesOverlap,
} from './linkify'

/** URL scheme carrying a detected path to the renderer. Must be listed in
 *  `markdownSanitizeSchema.protocols.href` and passed through
 *  `markdownUrlTransform`, or the sanitizer drops the href. */
export const LOCAL_PATH_PROTOCOL = 'localpath'

const HREF_PREFIX = `${LOCAL_PATH_PROTOCOL}://`

const PATH_ROOT_SOURCE = [
  String.raw`\/(?:Volumes|mnt|media|Users|home|tmp|private|var|Applications|Library)\/`,
  String.raw`~\/`,
  String.raw`\\\\[^\s\\\/]+\\`,
  String.raw`[A-Za-z]:[\\\/]`,
].join('|')

const FILE_URL_ROOT = String.raw`file:\/\/(?:localhost)?\/(?:[A-Za-z]:\/)?`
const HAS_PATH_ROOT = new RegExp(`${FILE_URL_ROOT}|${PATH_ROOT_SOURCE}`, 'i')
const PATH_AT_START = new RegExp(`^(?:${PATH_ROOT_SOURCE})(?=.)`)
const CONTROL_CHARACTERS = /\p{Cc}/u

/**
 * Characters a path may run through, as an exclusion set.
 *
 * Three groups are out. Characters no Windows path may hold and that would
 * break the generated markdown link: quotes, angle brackets, backtick, pipe,
 * the glob characters, square brackets (a `]` closes the link label) and the
 * colon. And CJK sentence punctuation, which ends the path the way whitespace
 * does in English — Chinese prose puts no space after a comma, so without this
 * the rest of the sentence is swallowed into the path.
 *
 * Full-width parentheses and brackets deliberately stay IN. Real directories
 * on the share are named like `01.01回顾性队列数据集（JIA）`, so treating
 * `）` as a terminator would truncate the path at its most distinctive
 * segment. A `）` that really is the end of a parenthetical is handled
 * instead by the balance-aware trim below, which can tell the two apart.
 */
const PATH_RUN =
  `[^\\s<>"'\`|*?\\[\\]:\u3000\u3001\u3002\u2026\u300c\u300d\u300e\u300f\uff01\uff0c\uff1a\uff1b\uff1f]+`

/**
 * A filesystem root followed by a run of path characters.
 *
 * The lookbehind rejects a preceding character that would make this the middle
 * of a longer token rather than the start of a path: a word character, another
 * separator, or the punctuation that glues a URL together. That is what keeps
 * `https://example.com/Volumes/x` out while letting through
 * every way prose actually introduces a path — after a space, a bracket, a
 * markdown delimiter, or a colon with no space after it — the last of which is
 * how a Chinese sentence introduces one, since full-width punctuation carries
 * its own spacing. An allow-list of opening characters cannot cover that
 * without enumerating punctuation in two writing systems.
 *
 * The run itself is defined by PATH_RUN below.
 */
const LOCAL_PATH_RE = new RegExp(
  `(?<![\\w/\\\\.\\-~%@=?&#])((${FILE_URL_ROOT}|${PATH_ROOT_SOURCE})${PATH_RUN})`,
  'gi'
)

/**
 * ASCII punctuation that ends the sentence rather than the path. CJK
 * punctuation is absent because PATH_RUN already stops before it, and
 * parentheses are absent because they need the balance check below.
 *
 * `/` is deliberately absent too: a trailing slash is how a writer marks the
 * value as a directory, and keeping it preserves that intent. `.` is trimmed
 * even though a filename contains dots, because a trailing dot is always the
 * end of a sentence — an extension never ends with one.
 */
const TRAILING_PUNCTUATION = /[.,;!?}]+$/

/** True when `path` closes a bracket it never opened, which means the closer
 *  belongs to the sentence ("(/Volumes/share/x)") rather than to a directory
 *  name ("…/数据集（JIA）"). */
function closesUnopened(path: string, open: string, close: string): boolean {
  let depth = 0
  for (const char of path) {
    if (char === open) depth += 1
    else if (char === close) depth -= 1
  }
  return depth < 0
}

/**
 * Strip the punctuation that belongs to the prose, one character at a time.
 *
 * A loop rather than one regex because the two rules interleave: `(/Volumes/x).`
 * needs the dot dropped before the paren is even the last character, and
 * `…（JIA）。` needs the paren KEPT after it becomes one.
 */
function trimSentenceTail(raw: string): string {
  let path = raw
  for (;;) {
    const trimmed = path.replace(TRAILING_PUNCTUATION, '')
    if (trimmed !== path) {
      path = trimmed
      continue
    }
    const last = path[path.length - 1]
    if (last === ')' && closesUnopened(path, '(', ')')) {
      path = path.slice(0, -1)
      continue
    }
    if (last === '\uff09' && closesUnopened(path, '\uff08', '\uff09')) {
      path = path.slice(0, -1)
      continue
    }
    return path
  }
}

/** True when the text might contain a path worth scanning for. */
export function hasLocalPath(text: string): boolean {
  return HAS_PATH_ROOT.test(text)
}

/** Read a delimited path, preserving literal percent signs outside file URLs. */
export function localPathFromText(text: string): string | null {
  const value = text.trim()
  if (CONTROL_CHARACTERS.test(value)) return null
  if (!/^file:/i.test(value)) return PATH_AT_START.test(value) ? value : null

  const match = /^file:\/\/(?:localhost)?(\/[^?#]+)(?:[?#].*)?$/i.exec(value)
  if (!match?.[1]) return null
  try {
    const path = decodeURIComponent(match[1])
    if (!/^\/[^/\\]/.test(path) || CONTROL_CHARACTERS.test(path)) return null
    return /^\/[a-z]:[/\\]/i.test(path) ? path.slice(1) : path
  } catch {
    return null
  }
}

/** Markdown destinations may have percent-encoded path segments. */
export function localPathFromDestination(href: string): string | null {
  if (/^file:/i.test(href)) return localPathFromText(href)
  try {
    return localPathFromText(decodeURIComponent(href))
  } catch {
    return localPathFromText(href)
  }
}

const UNQUOTED_LINK = /^\[([^[\]\r\n]+)\]\(([^<>\r\n]+)\)$/
const MARKDOWN_LINK_TITLE = /[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\))$/

/** Find paths in prose, including link destinations written with literal spaces. */
export function findLocalPathsInText(text: string): Array<{ start: number; end: number; text: string; path: string }> {
  if (!hasLocalPath(text)) return []
  const linkRanges = findMarkdownLinkRanges(text)
  const paths = []
  for (const range of linkRanges) {
    const match = UNQUOTED_LINK.exec(text.slice(range.start, range.end))
    if (!match) continue
    const destination = match[2]!.trim()
    if (!/[ \t]/.test(destination) || MARKDOWN_LINK_TITLE.test(destination)) continue
    const path = localPathFromDestination(destination)
    if (path) paths.push({ ...range, text: match[1]!, path })
  }
  for (const match of text.matchAll(LOCAL_PATH_RE)) {
    const raw = match[1]!
    const root = match[2]!
    const label = trimSentenceTail(raw)
    if (label.length <= root.length) continue
    const range = { start: match.index, end: match.index + label.length }
    if (linkRanges.some(existing => rangesOverlap(range, existing))) continue
    const path = localPathFromText(label)
    if (path) paths.push({ ...range, text: label, path })
  }
  return paths.sort((a, b) => a.start - b.start)
}

/**
 * Build the href a detected path travels on. Exported for tests and for the
 * surfaces that render a stored path (a project's collaboration space) through
 * the same component without going through markdown.
 *
 * `encodeURIComponent` leaves parentheses alone — they are legal URI
 * sub-delimiters — but this value is about to be written inside a markdown
 * link destination, where the FIRST unbalanced `)` ends it. A path such as
 * `/Volumes/share/x)y` would emit `](localpath://…x)y)`, which parses as a link
 * to `…x` followed by the literal text `y)`. So both are escaped here, where
 * the href is built, rather than in the one caller that happens to write
 * markdown today.
 */
export function localPathHref(path: string): string {
  const encoded = encodeURIComponent(path)
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
  return `${HREF_PREFIX}${encoded}`
}

/** The path a `localpath://` href carries, or `null` for any other href.
 *  Returns `null` rather than throwing on a malformed escape, so a corrupted
 *  href degrades to a plain link instead of crashing the renderer. */
export function localPathFromHref(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(HREF_PREFIX)) return null
  const encoded = href.slice(HREF_PREFIX.length)
  if (!encoded) return null
  try {
    const path = decodeURIComponent(encoded)
    return path.length > 0 ? path : null
  } catch {
    return null
  }
}

/**
 * Rewrite bare filesystem paths into markdown links carrying the
 * `localpath://` scheme.
 *
 * Runs BEFORE `preprocessLinks`: that pass has its own file-path detector
 * (extension-based, ASCII-only) which would otherwise turn
 * `/Volumes/share/report.md` into a site-relative link that navigates nowhere.
 * Emitting the markdown link first puts the span inside
 * `findMarkdownLinkRanges`, so the later pass leaves it alone.
 *
 * READ-ONLY SURFACES ONLY. Like `preprocessIssueIdentifiers`, this must never
 * run on the editable Tiptap path: the rewritten link would be serialized back
 * into the saved markdown and the stored content would grow a scheme the author
 * never typed.
 */
export function preprocessLocalPaths(text: string): string {
  const paths = findLocalPathsInText(text)
  if (paths.length === 0) return text

  const codeRanges = findCodeRanges(text)
  const htmlRanges = findHtmlTagRanges(text, codeRanges)

  let result = ''
  let lastIndex = 0
  for (const match of paths) {
    if (isInsideCode(match.start, codeRanges)) continue
    if (htmlRanges.some((range) => rangesOverlap(match, range))) continue

    const label = match.text.replace(/[\\[\]_*~]/g, '\\$&')
    result += `${text.slice(lastIndex, match.start)}[${label}](${localPathHref(match.path)})`
    lastIndex = match.end
  }

  if (lastIndex === 0) return text
  result += text.slice(lastIndex)
  return result
}

/** Map existing Markdown links and standalone inline-code paths before sanitize. */
export function remarkLocalPathLinks() {
  return (tree: Root) => {
    const pending: Parent[] = [tree]
    while (pending.length > 0) {
      const parent = pending.pop()!
      for (let index = 0; index < parent.children.length; index++) {
        const node = parent.children[index]!
        if (node.type === 'link' || node.type === 'definition') {
          const path = localPathFromDestination(node.url)
          if (path) node.url = localPathHref(path)
        } else if (node.type === 'inlineCode') {
          const path = localPathFromText(node.value)
          if (path) parent.children[index] = { type: 'link', url: localPathHref(path), children: [node], position: node.position }
        } else if (node.type !== 'linkReference' && 'children' in node) {
          pending.push(node)
        }
      }
    }
  }
}
