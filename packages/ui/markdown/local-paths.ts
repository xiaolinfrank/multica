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
const ROOT_AT_START = new RegExp(`^(?:${FILE_URL_ROOT}|${PATH_ROOT_SOURCE})`, 'i')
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

const PATH_RUN_AT_START = new RegExp(`^(${PATH_RUN})`)

const MAX_SPACES_PER_BARE_SEGMENT = 4

const KNOWN_FILE_EXTENSION = new RegExp(
  `\\.(?:${[
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx', 'csv', 'tsv',
    'md', 'mdx', 'txt', 'rtf', 'log', 'json', 'jsonl', 'yaml', 'yml', 'toml',
    'xml', 'ini', 'cfg', 'conf', 'env', 'html', 'htm', 'css', 'scss', 'less',
    'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'kt',
    'swift', 'c', 'cpp', 'h', 'hpp', 'rb', 'php', 'sh', 'bash', 'zsh', 'sql',
    'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'heic', 'tif', 'tiff',
    'mp3', 'wav', 'm4a', 'aac', 'flac', 'mp4', 'mov', 'avi', 'mkv', 'webm',
    'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'pkg', 'app', 'exe', 'msi',
    'key', 'pages', 'numbers', 'sketch', 'fig', 'psd', 'ai', 'eps', 'ics', 'eml', 'msg',
  ].join('|')})$`,
  'i'
)

const BARE_SPACE_STOPWORDS = new Set([
  'and', 'or', 'to', 'in', 'on', 'at', 'of', 'for', 'with', 'from', 'into',
  'onto', 'by', 'as', 'is', 'are', 'was', 'were', 'be', 'the', 'a', 'an',
  'this', 'that', 'then', 'but', 'if', 'when', 'where', 'vs', 'via', 'per',
  'ok', 'see', 'open', 'check', 'read', 'write', 'wrote', 'saved', 'put',
  'run', 'use', 'under', 'over', 'and/or',
  '和', '与', '或', '及', '到', '在', '把', '将', '对', '给', '从', '为',
  '的', '了', '是', '有', '看', '见', '放', '写', '存', '中', '里', '内',
  '下', '上', '后', '前', '等', '也', '都', '已', '请', '供', '再', '还',
  '就', '才', '只', '被', '由', '按', '向', '往', '完成', '即可', '查看',
  '确认', '如下', '参考', '所在', '路径', '目录', '文件',
])

const CODE_PREFIX_SEGMENT = /^(?:\d{1,4}(?:\.\d{1,3})?[A-Za-z]?|[A-Z]{1,5}\d{0,4}|[vV]\d+(?:\.\d+)*)$/
const HAS_HAN = /\p{Script=Han}/u
const CJK_PROSE_LEAD =
  /^(?:已|请|完|供|即|可|被|由|和|与|或|及|在|到|把|将|对|给|从|为|是|有|没|不|会|能|要|让|使|比|按|并|且|但|如|若|因|所|这|那|该|此|各|其|每|里|中|内|下|上|前|后|之|的|了|着|过|吗|呢|吧|呀|啊|发给|查看|确认|收到|处理|修改|更新|删除|提交|保存|写入|存放|位于|如下|以上|以下|之前|之后|里面|当中|目录|路径|文件夹)/

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["'", "'"],
  ['"', '"'],
  ['\u2018', '\u2019'],
  ['\u201c', '\u201d'],
]

const QUOTED_LOCAL_PATH_PATTERNS = QUOTE_PAIRS.map(([open, close]) => {
  const escapedClose = close.replace(/[\\\]^-]/g, '\\$&')
  // Require ASCII single quotes to end outside an ASCII word so contractions
  // like `don't` do not prematurely close a quoted path.
  const closeBoundary = close === "'" ? `(?![A-Za-z0-9_])` : ''
  return {
    open,
    close,
    re: new RegExp(
      `(?<![A-Za-z0-9_])${open}((${FILE_URL_ROOT}|${PATH_ROOT_SOURCE})[^\\r\\n<>\`|*?${escapedClose}]+)${close}${closeBoundary}`,
      'gi'
    ),
  }
})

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

function isProseStopword(token: string): boolean {
  const lower = token.toLowerCase()
  return BARE_SPACE_STOPWORDS.has(lower) || BARE_SPACE_STOPWORDS.has(token)
}

function isNewTokenRoot(token: string): boolean {
  return (
    token.startsWith('/') ||
    token.startsWith('\\') ||
    /^(?:https?|smb|ftp|mailto):/i.test(token) ||
    ROOT_AT_START.test(token)
  )
}

function lastSegmentOf(path: string, isWindowsStyle: boolean): string {
  const slash = path.lastIndexOf('/')
  const backslash = isWindowsStyle ? path.lastIndexOf('\\') : -1
  const sepIndex = Math.max(slash, backslash)
  return sepIndex >= 0 ? path.slice(sepIndex + 1) : path
}

/**
 * Extend a bare (unquoted) filesystem path across single spaces when the
 * continuation unambiguously belongs to the path rather than surrounding prose:
 * 1. Intermediate directory segments containing spaces before another `/` or `\`.
 * 2. Final filename segments containing spaces that end with a file extension.
 * 3. Numeric/code-prefixed CJK final directory names (e.g. `12 月平台验收目标`).
 */
function extendBarePathAcrossSpaces(
  text: string,
  start: number,
  initialEnd: number,
  isWindowsStyle: boolean
): number {
  let end = initialEnd
  const sepRegex = isWindowsStyle ? /[\\/]/ : /\//

  for (;;) {
    const current = text.slice(start, end)
    // Do not bridge past sentence-closing punctuation or trailing separators.
    if (trimSentenceTail(current) !== current) return end
    const tailSeg = lastSegmentOf(current, isWindowsStyle)
    if (!tailSeg || KNOWN_FILE_EXTENSION.test(tailSeg)) return end

    // Collect up to MAX_SPACES_PER_BARE_SEGMENT single-space-separated tokens.
    const tokens: Array<{ raw: string; trimmed: string; start: number; end: number }> = []
    let probe = end
    for (let count = 0; count < MAX_SPACES_PER_BARE_SEGMENT; count++) {
      if (text[probe] !== ' ' || text[probe + 1] === ' ') break
      const match = PATH_RUN_AT_START.exec(text.slice(probe + 1))
      if (!match) break
      const raw = match[1]!
      if (isNewTokenRoot(raw)) break
      const tokenStart = probe + 1
      const tokenEnd = tokenStart + raw.length
      const trimmed = trimSentenceTail(raw)
      if (!trimmed) break
      tokens.push({ raw, trimmed, start: tokenStart, end: tokenEnd })
      probe = tokenEnd
      // Stop collecting if this token ended the sentence or hit a separator.
      if (trimmed !== raw || sepRegex.test(raw)) break
    }
    if (tokens.length === 0) return end

    // 1. Intermediate directory segment ending at a path separator.
    const lastToken = tokens[tokens.length - 1]!
    const sepPos = lastToken.raw.search(sepRegex)
    if (sepPos > 0) {
      const beforeSep = lastToken.raw.slice(0, sepPos)
      const leadingTokensValid =
        tokens.slice(0, -1).every((t) => !isProseStopword(t.trimmed)) &&
        !isProseStopword(beforeSep)
      if (leadingTokensValid) {
        end = lastToken.start + lastToken.trimmed.length
        // Keep looping in case later directory segments or filenames also hold spaces.
        if (lastToken.trimmed === lastToken.raw) continue
        return end
      }
    }

    // 2. Final filename segment ending with a recognized file extension.
    let extEnd = -1
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (sepRegex.test(tok.raw)) break
      if (i > 0 && isProseStopword(tokens[i - 1]!.trimmed)) break
      if (isProseStopword(tok.trimmed) && !KNOWN_FILE_EXTENSION.test(tok.trimmed)) break
      if (KNOWN_FILE_EXTENSION.test(tok.trimmed)) {
        extEnd = tok.start + tok.trimmed.length
        break
      }
    }
    if (extEnd > end) return extEnd

    // 3. Numeric/code-prefixed CJK final directory segment (e.g. `12 月平台验收目标`).
    const first = tokens[0]!
    if (
      !sepRegex.test(first.raw) &&
      CODE_PREFIX_SEGMENT.test(tailSeg) &&
      first.trimmed.length >= 2 &&
      HAS_HAN.test(first.trimmed) &&
      !isProseStopword(first.trimmed) &&
      !CJK_PROSE_LEAD.test(first.trimmed)
    ) {
      return first.start + first.trimmed.length
    }

    return end
  }
}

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

function unwrapMatchingQuotes(value: string): string | null {
  if (value.length < 2) return null
  for (const [open, close] of QUOTE_PAIRS) {
    if (value.startsWith(open) && value.endsWith(close)) {
      const inner = value.slice(open.length, value.length - close.length)
      if (inner.length > 0 && !inner.includes(close)) return inner
    }
  }
  return null
}

/** Read a delimited path, preserving literal percent signs outside file URLs. */
export function localPathFromText(text: string): string | null {
  let value = text.trim()
  if (CONTROL_CHARACTERS.test(value)) return null
  const unwrapped = unwrapMatchingQuotes(value)
  if (unwrapped !== null) value = unwrapped.trim()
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

function hasMarkdownLinkTitle(destination: string): boolean {
  const match = MARKDOWN_LINK_TITLE.exec(destination)
  if (!match) return false
  // CommonMark only treats a trailing title as valid when the URL before it
  // contains no whitespace. If the prefix already has spaces, the destination
  // is a spaced path such as `/Volumes/shared/12 月目标 (最终版)`.
  return !/[ \t]/.test(destination.slice(0, match.index))
}

/** Find paths in prose, including quoted paths and spaced destinations. */
export function findLocalPathsInText(text: string): Array<{ start: number; end: number; text: string; path: string }> {
  if (!hasLocalPath(text)) return []
  const linkRanges = findMarkdownLinkRanges(text)
  const claimedRanges: Array<{ start: number; end: number }> = [...linkRanges]
  const paths: Array<{ start: number; end: number; text: string; path: string }> = []

  for (const range of linkRanges) {
    const match = UNQUOTED_LINK.exec(text.slice(range.start, range.end))
    if (!match) continue
    const destination = match[2]!.trim()
    if (!/[ \t]/.test(destination) || hasMarkdownLinkTitle(destination)) continue
    const path = localPathFromDestination(destination)
    if (path) paths.push({ ...range, text: match[1]!, path })
  }

  // Quoted paths (`'...'`, `"..."`, `‘...’`, `“...”`) delimit spaces explicitly.
  const quotedCandidates: Array<{
    outerStart: number
    outerEnd: number
    innerStart: number
    innerEnd: number
    raw: string
    root: string
  }> = []
  for (const { open, re } of QUOTED_LOCAL_PATH_PATTERNS) {
    for (const match of text.matchAll(re)) {
      const raw = match[1]!
      const root = match[2]!
      if (raw.slice(root.length).trim().length === 0) continue
      const outerStart = match.index
      const outerEnd = outerStart + match[0].length
      const innerStart = outerStart + open.length
      quotedCandidates.push({
        outerStart,
        outerEnd,
        innerStart,
        innerEnd: innerStart + raw.length,
        raw,
        root,
      })
    }
  }
  quotedCandidates.sort((a, b) => a.outerStart - b.outerStart || b.raw.length - a.raw.length)
  for (const candidate of quotedCandidates) {
    const outerRange = { start: candidate.outerStart, end: candidate.outerEnd }
    if (claimedRanges.some((existing) => rangesOverlap(outerRange, existing))) continue
    const path = localPathFromText(candidate.raw)
    if (!path) continue
    claimedRanges.push(outerRange)
    paths.push({
      start: candidate.innerStart,
      end: candidate.innerEnd,
      text: candidate.raw,
      path,
    })
  }

  for (const match of text.matchAll(LOCAL_PATH_RE)) {
    const raw = match[1]!
    const root = match[2]!
    const start = match.index
    const isFileUrl = /^file:/i.test(root)
    const isWindowsStyle = root.startsWith('\\\\') || /^[A-Za-z]:\\/.test(root)
    const extendedEnd = isFileUrl
      ? start + raw.length
      : extendBarePathAcrossSpaces(text, start, start + raw.length, isWindowsStyle)
    const label = trimSentenceTail(text.slice(start, extendedEnd))
    if (label.length <= root.length) continue
    const range = { start, end: start + label.length }
    if (claimedRanges.some((existing) => rangesOverlap(range, existing))) continue
    const path = localPathFromText(label)
    if (!path) continue
    claimedRanges.push(range)
    paths.push({ ...range, text: label, path })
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
