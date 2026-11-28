// Allow-list sanitizer for the hast tree rendered by react-markdown.
// Chat messages, agent reasoning and artifacts are attacker-controlled (anyone who can chat with a
// public chatflow can store them), so it must run after every other rehype plugin, including
// rehype-raw (raw HTML) and rehype-mathjax (whose SVG output carries user TeX such as \href,
// \style, \cssId and \class).

const CLOBBER_PREFIX = 'user-content-'

// Elements removed together with their content. Anything else that is not allowed is unwrapped.
const STRIP_WITH_CONTENT = new Set([
    'applet',
    'base',
    'embed',
    'foreignobject',
    'frame',
    'frameset',
    'head',
    'iframe',
    'link',
    'math',
    'meta',
    'noembed',
    'noframes',
    'noscript',
    'object',
    'plaintext',
    'script',
    'select',
    'style',
    'template',
    'textarea',
    'title',
    'xmp'
])

const GLOBAL_PROPERTIES = [
    'id',
    'className',
    'title',
    'lang',
    'dir',
    'role',
    'ariaLabel',
    'ariaHidden',
    'ariaDescribedBy',
    'ariaLabelledBy'
]

const SVG_PAINT = ['fill', 'stroke', 'strokeWidth', 'transform']

const ALLOWED_ELEMENTS = new Map(
    Object.entries({
        a: ['href'],
        abbr: [],
        b: [],
        bdi: [],
        bdo: [],
        blockquote: ['cite'],
        br: [],
        caption: [],
        cite: [],
        code: [],
        col: ['span', 'width'],
        colgroup: ['span'],
        dd: [],
        del: ['cite'],
        details: ['open'],
        dfn: [],
        div: [],
        dl: [],
        dt: [],
        em: [],
        figcaption: [],
        figure: [],
        h1: [],
        h2: [],
        h3: [],
        h4: [],
        h5: [],
        h6: [],
        hr: [],
        i: [],
        img: ['src', 'alt', 'width', 'height'],
        input: ['type', 'checked', 'disabled'],
        ins: ['cite'],
        kbd: [],
        li: ['value'],
        mark: [],
        ol: ['start', 'reversed', 'type'],
        p: [],
        pre: [],
        q: ['cite'],
        rp: [],
        rt: [],
        ruby: [],
        s: [],
        samp: [],
        section: [],
        small: [],
        span: [],
        strike: [],
        strong: [],
        sub: [],
        summary: [],
        sup: [],
        table: [],
        tbody: [],
        td: ['align', 'colSpan', 'rowSpan'],
        tfoot: [],
        th: ['align', 'colSpan', 'rowSpan', 'scope'],
        thead: [],
        tr: [],
        tt: [],
        u: [],
        ul: [],
        var: [],
        wbr: [],

        // MathJax SVG output (rehype-mathjax)
        'mjx-container': ['jax', 'display', 'justify', 'width', 'style'],
        'mjx-tool': [],
        'mjx-tip': [],
        svg: ['xmlns', 'xmlnsXLink', 'width', 'height', 'viewBox', 'focusable', 'preserveAspectRatio', 'style'],
        defs: [],
        g: SVG_PAINT,
        path: ['d', ...SVG_PAINT],
        use: ['xLinkHref', 'href', 'x', 'y', 'width', 'height', ...SVG_PAINT],
        rect: ['x', 'y', 'rx', 'ry', 'width', 'height', 'pointerEvents', ...SVG_PAINT],
        line: ['x1', 'y1', 'x2', 'y2', ...SVG_PAINT],
        ellipse: ['cx', 'cy', 'rx', 'ry', ...SVG_PAINT],
        polygon: ['points', ...SVG_PAINT],
        text: ['x', 'y', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', ...SVG_PAINT]
    }).map(([tag, properties]) => [tag, new Set([...GLOBAL_PROPERTIES, ...properties])])
)

const URL_PROPERTIES = new Set(['href', 'src', 'cite'])
const SAFE_PROTOCOLS = new Set(['http', 'https', 'mailto', 'tel'])
const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|gif|jpe?g|webp|bmp|svg\+xml)[;,]/i

const ALLOWED_CLASS_NAMES = new Set([
    'contains-task-list',
    'data-footnote-backref',
    'footnotes',
    'MathJax',
    'math',
    'math-display',
    'math-inline',
    'sr-only',
    'task-list-item'
])
const LANGUAGE_CLASS_NAME = /^language-[\w#+.-]+$/

// Only the inline sizing MathJax puts on its <svg> and <mjx-container> elements.
const SAFE_STYLE_DECLARATION =
    /^\s*(?:vertical-align|margin-left|margin-right|min-width|max-width|width|height)\s*:\s*-?(?:\d+(?:\.\d+)?|\.\d+)(?:ex|em|px|%)?\s*$/i

const DATA_PROPERTY = /^data[A-Z0-9]/

function prefixId(value) {
    const id = String(value)
    return id.startsWith(CLOBBER_PREFIX) ? id : CLOBBER_PREFIX + id
}

// Browsers drop tabs and newlines anywhere in a URL and C0 controls or spaces around it.
function normalizeUrl(value) {
    const url = String(value).replace(/[\t\n\r]/g, '')
    let start = 0
    let end = url.length
    while (start < end && url.charCodeAt(start) <= 0x20) start++
    while (end > start && url.charCodeAt(end - 1) <= 0x20) end--
    return url.slice(start, end)
}

function isSafeUrl(value, tag) {
    const url = normalizeUrl(value)
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)
    if (!scheme) return true
    if (tag === 'img' && SAFE_IMAGE_DATA_URL.test(url)) return true
    return SAFE_PROTOCOLS.has(scheme[1].toLowerCase())
}

function isSafeStyle(value) {
    const declarations = String(value)
        .split(';')
        .filter((declaration) => declaration.trim() !== '')
    return declarations.length > 0 && declarations.every((declaration) => SAFE_STYLE_DECLARATION.test(declaration))
}

function sanitizeProperty(tag, name, value) {
    if (value === null || value === undefined) return undefined

    switch (name) {
        case 'id':
            return prefixId(value)
        case 'ariaDescribedBy':
        case 'ariaLabelledBy': {
            const ids = (Array.isArray(value) ? value : String(value).split(/\s+/)).filter(Boolean)
            return ids.length ? ids.map(prefixId) : undefined
        }
        case 'className': {
            const classes = (Array.isArray(value) ? value : String(value).split(/\s+/)).filter(
                (item) => ALLOWED_CLASS_NAMES.has(item) || LANGUAGE_CLASS_NAME.test(item)
            )
            return classes.length ? classes : undefined
        }
        case 'style':
            return isSafeStyle(value) ? String(value) : undefined
        default:
            break
    }

    if (tag === 'use' && (name === 'href' || name === 'xLinkHref')) {
        const ref = String(value)
        return ref.startsWith('#') ? '#' + prefixId(ref.slice(1)) : undefined
    }

    if (URL_PROPERTIES.has(name)) {
        if (!isSafeUrl(value, tag)) return undefined
        const url = String(value)
        return tag === 'a' && url.startsWith('#') ? '#' + prefixId(url.slice(1)) : url
    }

    if (SVG_PAINT.includes(name) && /url\s*\(/i.test(String(value))) return undefined

    return value
}

function sanitizeProperties(tag, properties, allowed) {
    const result = {}
    for (const name of Object.keys(properties)) {
        if (!allowed.has(name) && !DATA_PROPERTY.test(name)) continue
        const value = sanitizeProperty(tag, name, properties[name])
        if (value !== undefined) result[name] = value
    }
    return result
}

function sanitizeElement(node) {
    const tag = String(node.tagName).toLowerCase()
    if (STRIP_WITH_CONTENT.has(tag)) return []

    sanitizeChildren(node)

    const allowed = ALLOWED_ELEMENTS.get(tag)
    if (!allowed) return node.children

    node.properties = sanitizeProperties(tag, node.properties || {}, allowed)

    if (tag === 'input') {
        if (node.properties.type !== 'checkbox') return []
        node.properties.disabled = true
    }

    return [node]
}

function sanitizeChildren(parent) {
    const children = []
    for (const child of parent.children || []) {
        if (child.type === 'text') {
            children.push(child)
        } else if (child.type === 'raw') {
            children.push({ type: 'text', value: child.value })
        } else if (child.type === 'element') {
            for (const node of sanitizeElement(child)) children.push(node)
        }
    }
    parent.children = children
}

export function rehypeSanitize() {
    return (tree) => {
        sanitizeChildren(tree)
    }
}

// Replaces the markdown tree with a single raw HTML node so the input is parsed as HTML (by rehype-raw)
// rather than as markdown, and then goes through the same sanitizer.
export function remarkHtmlOnly() {
    return (tree, file) => {
        tree.children = [{ type: 'html', value: file.value === undefined || file.value === null ? '' : String(file.value) }]
    }
}
