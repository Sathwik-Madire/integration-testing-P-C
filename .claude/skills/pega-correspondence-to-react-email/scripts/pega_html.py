#!/usr/bin/env python3
"""
Pega correspondence HTML  <->  tree  ->  JSX.   (standard library only)

Pega stores a correspondence body (Rule-Obj-Corr.pySourceStream, Rule-Corr-Fragment, paragraphs) as HTML with
JSP-style tags. Supported (everything else is reported, never silently dropped):

  <pega:reference name=".Prop"/>  <p:r n=".Prop"/>        merge field             -> {fmt(get(base, "Prop"))}
  <<.Prop>>   &lt;&lt;.Prop&gt;&gt;   {.Prop}               older merge syntaxes     -> same
  <pega:when test="WhenRule">  / java= / name=            conditional block       -> {when("WhenRule", d) ? (...) : null}
  <pega:otherwise>  (after one or more pega:when)         else branch             -> ternary chain
  <pega:choose> ... </pega:choose>                        grouping only           -> its when/otherwise children
  <pega:forEach name=".List">  ($this.X inside)           repeat                  -> {list(get(base,"List")).map((item, i) => ...)}
  <pega:withEmbedded name=".Page">  (.X inside = Page.X)  change context          -> base switches to get(base,"Page")
  <pega:include name="Frag"/>                             fragment                -> <Frag_Frag data={d} .../>
  <style>                                                 CSS kept byte-exact     -> dangerouslySetInnerHTML
  <!-- comments -->, <script>, on* handlers               not representable/safe  -> dropped + reported

Three functions are public:
  parse(html)                -> Node tree (+ list of problems)
  to_jsx(tree, ...)          -> JSX source for the body
  render(tree, mode, ...)    -> HTML string: mode='pega' re-creates the Pega source (fidelity check),
                                mode='sample' renders with sample values (what React must produce)
  canonical(html)            -> token list used to compare two HTML strings structurally and textually
"""
import html as htmllib
import json
import re
from html.parser import HTMLParser

VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}
PEGA_TAGS = {'pega:reference', 'p:r', 'pega:when', 'pega:otherwise', 'pega:choose', 'pega:foreach', 'pega:withembedded',
             'pega:include', 'pega:lookup', 'pega:save', 'pega:param', 'pega:withreference', 'pega:static', 'pega:url'}
ATTR_MAP = {'class': 'className', 'for': 'htmlFor', 'tabindex': 'tabIndex', 'colspan': 'colSpan', 'rowspan': 'rowSpan',
            'cellpadding': 'cellPadding', 'cellspacing': 'cellSpacing', 'maxlength': 'maxLength', 'readonly': 'readOnly',
            'frameborder': 'frameBorder', 'http-equiv': 'httpEquiv', 'accept-charset': 'acceptCharset', 'crossorigin': 'crossOrigin',
            'srcset': 'srcSet', 'usemap': 'useMap', 'datetime': 'dateTime', 'contenteditable': 'contentEditable',
            'spellcheck': 'spellCheck', 'xml:lang': 'xmlLang', 'xml:space': 'xmlSpace', 'xmlns:xlink': 'xmlnsXlink',
            'charset': 'charSet', 'novalidate': 'noValidate', 'autocomplete': 'autoComplete', 'enctype': 'encType',
            'marginwidth': 'marginWidth', 'marginheight': 'marginHeight', 'allowfullscreen': 'allowFullScreen'}
BOOL_ATTRS = {'checked', 'disabled', 'selected', 'readonly', 'multiple', 'hidden', 'required', 'autofocus', 'novalidate', 'allowfullscreen'}
REF_RE = r'(?:\.|\$this\.|\$THIS\.|Param\.|param\.)[A-Za-z_][\w]*(?:\(\d+\))?(?:\.[A-Za-z_]\w*(?:\(\d+\))?)*'


class Node:
    __slots__ = ('kind', 'tag', 'attrs', 'children', 'text', 'raw')

    def __init__(self, kind, tag=None, attrs=None, text=None, raw=None):
        self.kind, self.tag, self.attrs, self.children, self.text, self.raw = kind, tag, attrs or [], [], text, raw

    def attr(self, *names):
        for n in names:
            for k, v in self.attrs:
                if k == n:
                    return v
        return None


def preprocess(src):
    """Older merge syntaxes -> <pega:reference>. Only outside <style>/<script>."""
    def fix(chunk):
        chunk = re.sub(r'&lt;&lt;\s*(%s)\s*&gt;&gt;' % REF_RE, r'<pega:reference name="\1"></pega:reference>', chunk)
        chunk = re.sub(r'<<\s*(%s)\s*>>' % REF_RE, r'<pega:reference name="\1"></pega:reference>', chunk)
        chunk = re.sub(r'\{\s*(%s)\s*\}' % REF_RE, r'<pega:reference name="\1"></pega:reference>', chunk)
        return chunk
    parts = re.split(r'(<(?:style|script)\b.*?</(?:style|script)\s*>)', src, flags=re.S | re.I)
    return ''.join(p if i % 2 else fix(p) for i, p in enumerate(parts))


class _Builder(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node('root')
        self.stack = [self.root]
        self.problems = []
        self.doctype = None

    def handle_starttag(self, tag, attrs):
        n = Node('el', tag, attrs)
        self.stack[-1].children.append(n)
        if tag not in VOID:
            self.stack.append(n)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(Node('el', tag, attrs))

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                if i != len(self.stack) - 1:
                    self.problems.append('closing </%s> also closes unclosed %s' % (tag, [s.tag for s in self.stack[i + 1:]]))
                del self.stack[i:]
                return
        self.problems.append('stray closing tag </%s> ignored' % tag)

    def handle_data(self, data):
        if data:
            cur = self.stack[-1]
            if cur.children and cur.children[-1].kind == 'text':
                cur.children[-1].text += data
            else:
                cur.children.append(Node('text', text=data))

    def handle_comment(self, data):
        self.stack[-1].children.append(Node('comment', text=data))

    def handle_decl(self, decl):
        self.doctype = decl

    def unknown_decl(self, data):
        self.problems.append('unsupported declaration <!%s> dropped' % data[:40])

    def handle_pi(self, data):
        self.problems.append('processing instruction <?%s> dropped' % data[:40])


def parse(src):
    b = _Builder()
    b.feed(preprocess(src or ''))
    b.close()
    if len(b.stack) > 1:
        b.problems.append('unclosed tags at end: %s' % [s.tag for s in b.stack[1:]])
    return b.root, b.doctype, b.problems


# --------------------------------------------------------------------------- references
def ref_target(name, scope):
    """('base expr', 'path') for a Pega reference inside the current scope."""
    n = (name or '').strip()
    low = n.lower()
    if low.startswith('$this.'):
        return scope['item'] or scope['base'], _path(n[6:])
    if low.startswith('param.'):
        return 'params', _path(n[6:])
    if n.startswith('.'):
        return scope['base'], _path(n[1:])
    # unqualified page reference (e.g. OperatorID.pyUserName, pxRequestor.x) -> top-level data
    return 'd', _path(n)


def _path(p):
    p = re.sub(r'\((\d+)\)', lambda m: '.%d' % (int(m.group(1)) - 1), p)
    return re.sub(r'\(([A-Za-z_]\w*)\)', r'.\1', p)


# --------------------------------------------------------------------------- JSX emitter
def _chain(children, i):
    """pega:when at children[i] followed by more pega:when / one pega:otherwise -> (chain, next index, skipped whitespace)."""
    chain, j, ws, pending = [children[i]], i + 1, '', ''
    while j < len(children):
        nx = children[j]
        if nx.kind == 'text' and not nx.text.strip():
            pending += nx.text
            j += 1
            continue
        if nx.kind == 'el' and nx.tag in ('pega:when', 'pega:otherwise'):
            chain.append(nx)
            ws += pending
            pending = ''
            j += 1
            if nx.tag == 'pega:otherwise':
                break
            continue
        break
    # whitespace after the last chain member is not part of the chain: give it back
    if pending:
        k = j
        while k > i and children[k - 1].kind == 'text' and not children[k - 1].text.strip():
            k -= 1
        j = k
    return chain, j, ws


def _js(s):
    return json.dumps(s, ensure_ascii=False)


def _css_obj(style):
    parts = []
    for decl in re.split(r';(?![^(]*\))', style or ''):
        if ':' not in decl:
            continue
        k, v = decl.split(':', 1)
        k, v = k.strip(), v.strip()
        if not k:
            continue
        if k.startswith('--'):
            key = _js(k)
        else:
            key = re.sub(r'-([a-z])', lambda m: m.group(1).upper(), k.lower())
            if key.startswith('Ms'):
                key = 'ms' + key[2:]
            key = key if re.match(r'^[A-Za-z_$][\w$]*$', key) else _js(key)
        parts.append('%s: %s' % (key, _js(v)))
    return '{{ %s }}' % ', '.join(parts)


class JSXEmitter:
    def __init__(self, includes_known, problems):
        self.includes_known = includes_known     # {UPPER fragment name: component ident}
        self.problems = problems
        self.merge_fields, self.whens, self.lists, self.includes = set(), [], set(), set()
        self.counter = 0

    def emit_children(self, children, scope, ind):
        out = []
        i = 0
        while i < len(children):
            c = children[i]
            if c.kind == 'el' and c.tag == 'pega:when':
                chain, j, ws = _chain(children, i)
                out.append(self.emit_chain(chain, scope, ind))
                if ws:      # whitespace between chained when/otherwise: Pega outputs it; kept after the branch
                    out.append(self.emit(Node('text', text=ws), scope, ind))
                i = j
                continue
            s = self.emit(c, scope, ind)
            if s is not None:
                out.append(s)
            i += 1
        return out

    def cond_js(self, node, scope):
        test = node.attr('test', 'name', 'java', 'when')
        if test is None:
            self.problems.append('pega:when without test/name - treated as false')
            return 'false'
        t = test.strip()
        m = re.match(r'^<%=\s*(.*?)\s*%>$', t, re.S)
        if m:
            self.problems.append('pega:when java expression kept as when("%s") - implement it in conditions.js' % m.group(1)[:60])
            t = m.group(1)
        # property existence form: <pega:when name=".Prop" exists> / test=".Prop"
        if t.startswith('.') and re.fullmatch(REF_RE, t):
            b, p = ref_target(t, scope)
            return 'present(get(%s, %s))' % (b, _js(p))
        self.whens.append(t)
        return 'when(%s, %s, %s)' % (_js(t), scope['base'], 'params')

    def emit_chain(self, chain, scope, ind):
        pad = '  ' * ind
        expr = 'null'
        for n in reversed(chain):
            body = self.frag(n.children, scope, ind + 1)
            if n.tag == 'pega:otherwise':
                expr = body
            else:
                expr = '%s ? %s : %s' % (self.cond_js(n, scope), body, expr)
        return '%s{%s}' % (pad, expr)

    def frag(self, children, scope, ind):
        inner = self.emit_children(children, scope, ind + 1)
        if not inner:
            return 'null'
        pad = '  ' * ind
        return '(\n%s<>\n%s\n%s</>\n%s)' % (pad, '\n'.join(inner), pad, '  ' * max(ind - 1, 0))

    def emit(self, n, scope, ind):
        pad = '  ' * ind
        if n.kind == 'text':
            t = n.text
            if not t:
                return None
            if '\n' in t or t != t.strip() or re.search(r'[{}<>&"\']', t) or t.strip() == '':
                return '%s{%s}' % (pad, _js(t))
            return pad + t
        if n.kind == 'comment':
            self.problems.append('HTML comment dropped (JSX cannot output comments): <!--%s-->' % n.text[:40].replace('\n', ' '))
            return None
        tag = n.tag
        if tag in ('pega:reference', 'p:r'):
            name = n.attr('name', 'n')
            if not name:
                self.problems.append('pega:reference without name')
                return None
            for k, v in n.attrs:
                if k not in ('name', 'n'):
                    self.problems.append('pega:reference %s attribute %s="%s" ignored (formatting is done by fmt())' % (name, k, v))
            b, p = ref_target(name, scope)
            if b == 'd' or b == scope['base']:
                self.merge_fields.add(p if b == 'd' else (scope['prefix'] + p))
            return '%s{fmt(get(%s, %s))}' % (pad, b, _js(p))
        if tag == 'pega:otherwise':
            self.problems.append('pega:otherwise without preceding pega:when - rendered unconditionally')
            return '\n'.join(self.emit_children(n.children, scope, ind))
        if tag == 'pega:choose':
            return '\n'.join(self.emit_children(n.children, scope, ind))
        if tag == 'pega:foreach':
            name = n.attr('name', 'n')
            b, p = ref_target(name or '', scope)
            self.lists.add(scope['prefix'] + p if b == scope['base'] else p)
            self.counter += 1
            item, idx = 'item%d' % self.counter, 'i%d' % self.counter
            sub = dict(base=item, item=item, prefix=(scope['prefix'] + p + '[].') if b == scope['base'] else p + '[].')
            inner = self.emit_children(n.children, sub, ind + 2)
            return '%s{list(get(%s, %s)).map((%s, %s) => (\n%s  <React.Fragment key={%s}>\n%s\n%s  </React.Fragment>\n%s))}' % (
                pad, b, _js(p), item, idx, pad, idx, '\n'.join(inner), pad, pad)
        if tag in ('pega:withembedded', 'pega:withreference'):
            name = n.attr('name', 'n')
            b, p = ref_target(name or '', scope)
            self.counter += 1
            pg = 'page%d' % self.counter
            sub = dict(base=pg, item=scope['item'], prefix=scope['prefix'] + p + '.')
            inner = self.emit_children(n.children, sub, ind + 2)
            return '%s{((%s) => (\n%s  <>\n%s\n%s  </>\n%s))(get(%s, %s) || {})}' % (pad, pg, pad, '\n'.join(inner), pad, pad, b, _js(p))
        if tag == 'pega:include':
            name = n.attr('name', 'n') or ''
            comp = self.includes_known.get(name.upper())
            if not comp:
                self.problems.append('pega:include %s: fragment not in export - placeholder rendered' % name)
                return '%s{missingFragment(%s)}' % (pad, _js(name))
            self.includes.add((name, comp))
            return '%s<%s data={d} params={params} when={when} />' % (pad, comp)
        if tag in PEGA_TAGS:
            self.problems.append('<%s> is not supported - dropped (content: %d child nodes)' % (tag, len(n.children)))
            return None
        if tag == 'script':
            self.problems.append('<script> dropped (not allowed in e-mail)')
            return None
        attrs = []
        for k, v in n.attrs:
            lk = k.lower()
            if lk.startswith('on'):
                self.problems.append('event handler %s dropped' % k)
                continue
            if lk == 'style':
                attrs.append('style=%s' % _css_obj(v or ''))
                continue
            jk = ATTR_MAP.get(lk, k if (':' not in k or lk.startswith(('xmlns', 'xml'))) else k)
            if ':' in jk:
                jk = re.sub(r':(\w)', lambda m: m.group(1).upper(), jk)
            if v is None:
                attrs.append('%s={true}' % jk if lk in BOOL_ATTRS else '%s=""' % jk)
            elif lk in BOOL_ATTRS:
                attrs.append('%s={true}' % jk)
            elif re.search(r'["&\\\n{}]', v):
                attrs.append('%s={%s}' % (jk, _js(v)))
            else:
                attrs.append('%s="%s"' % (jk, v))
        a = (' ' + ' '.join(attrs)) if attrs else ''
        if tag in ('style',):
            css = ''.join(c.text for c in n.children if c.kind == 'text')
            return '%s<style%s dangerouslySetInnerHTML={{ __html: %s }} />' % (pad, a, _js(css))
        if tag in VOID or not n.children:
            if tag in VOID:
                return '%s<%s%s />' % (pad, tag, a)
            return '%s<%s%s></%s>' % (pad, tag, a, tag)
        inner = self.emit_children(n.children, scope, ind + 1)
        return '%s<%s%s>\n%s\n%s</%s>' % (pad, tag, a, '\n'.join(inner), pad, tag)


def to_jsx(root, includes_known=None):
    problems = []
    em = JSXEmitter(includes_known or {}, problems)
    body = em.emit_children(root.children, dict(base='d', item=None, prefix=''), 3)
    return dict(body='\n'.join(body) if body else '      {null}', merge_fields=sorted(em.merge_fields), whens=sorted(set(em.whens)),
                lists=sorted(em.lists), includes=sorted(em.includes), problems=problems)


# --------------------------------------------------------------------------- reference renderer (Python, independent of React)
def _get(obj, path):
    cur = obj
    for p in path.split('.'):
        if cur is None:
            return None
        if isinstance(cur, list):
            cur = cur[int(p)] if p.isdigit() and int(p) < len(cur) else None
        elif isinstance(cur, dict):
            cur = cur.get(p)
        else:
            return None
    return cur


def _fmt(v):
    if v is None:
        return ''
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def render(root, mode='pega', data=None, params=None, when_value=True, fragments=None, doctype=None):
    """
    mode='pega'  : serialise the tree back to Pega HTML (pega tags kept) - must equal the stored source.
    mode='sample': what the React component must output for (data, params) with every When = when_value.
    """
    out = []
    data, params = data or {}, params or {}

    def attrs_html(n):
        s = ''
        for k, v in n.attrs:
            if mode == 'sample' and k.lower().startswith('on'):
                continue
            s += ' %s' % k if v is None else ' %s="%s"' % (k, htmllib.escape(v, quote=True))
        return s

    def walk(children, scope):
        i = 0
        while i < len(children):
            c = children[i]
            if mode == 'sample' and c.kind == 'el' and c.tag == 'pega:when':
                chain, j, ws = _chain(children, i)
                for n in chain:
                    t = (n.attr('test', 'name', 'java', 'when') or '').strip()
                    if n.tag == 'pega:otherwise':
                        walk(n.children, scope)
                        break
                    ok = (_get(scope['base_obj'], _path(t[1:])) not in (None, '')) if (t.startswith('.') and re.fullmatch(REF_RE, t)) else when_value
                    if ok:
                        walk(n.children, scope)
                        break
                if ws:
                    out.append(htmllib.escape(ws, quote=False))
                i = j
                continue
            one(c, scope)
            i += 1

    def one(n, scope):
        if n.kind == 'text':
            out.append(htmllib.escape(n.text, quote=False) if mode == 'sample' else n.text)
            return
        if n.kind == 'comment':
            if mode == 'pega':
                out.append('<!--%s-->' % n.text)
            return
        tag = n.tag
        if mode == 'pega' or tag not in PEGA_TAGS:
            if mode == 'sample' and tag == 'script':
                return
            if tag in VOID:
                out.append('<%s%s>' % (tag, attrs_html(n)))
                return
            out.append('<%s%s>' % (tag, attrs_html(n)))
            if tag in ('style', 'script') and mode == 'sample':
                out.append(''.join(c.text for c in n.children if c.kind == 'text'))
            else:
                walk(n.children, scope) if mode == 'sample' else [one(c, scope) for c in n.children]
            out.append('</%s>' % tag)
            return
        # sample mode, pega tags
        if tag in ('pega:reference', 'p:r'):
            nm = (n.attr('name', 'n') or '').strip()
            low = nm.lower()
            if low.startswith('$this.'):
                v = _get(scope['item_obj'] if scope['item_obj'] is not None else scope['base_obj'], _path(nm[6:]))
            elif low.startswith('param.'):
                v = _get(params, _path(nm[6:]))
            elif nm.startswith('.'):
                v = _get(scope['base_obj'], _path(nm[1:]))
            else:
                v = _get(data, _path(nm))
            out.append(htmllib.escape(_fmt(v), quote=False))
        elif tag in ('pega:choose', 'pega:otherwise'):
            walk(n.children, scope)
        elif tag == 'pega:foreach':
            nm = (n.attr('name', 'n') or '').strip()
            lst = _get(scope['item_obj'] if nm.lower().startswith('$this.') and scope['item_obj'] is not None else scope['base_obj'],
                       _path(nm.split('.', 1)[1] if nm.lower().startswith('$this.') else nm.lstrip('.')))
            for it in (lst if isinstance(lst, list) else []):
                walk(n.children, dict(base_obj=it, item_obj=it))
        elif tag in ('pega:withembedded', 'pega:withreference'):
            nm = (n.attr('name', 'n') or '').strip()
            pg = _get(scope['base_obj'], _path(nm.lstrip('.'))) or {}
            walk(n.children, dict(base_obj=pg, item_obj=scope['item_obj']))
        elif tag == 'pega:include':
            nm = (n.attr('name', 'n') or '').upper()
            if fragments and nm in fragments:
                walk(fragments[nm].children, dict(base_obj=data, item_obj=None))
            else:
                out.append('[missing fragment %s]' % htmllib.escape(n.attr('name', 'n') or '', quote=False))
        # other pega tags: dropped (reported by the emitter)

    if mode == 'sample':
        walk(root.children, dict(base_obj=data, item_obj=None))
    else:
        for c in root.children:
            one(c, None)
    s = ''.join(out)
    if doctype and mode == 'pega':
        s = '<!%s>' % doctype + s
    return s


# --------------------------------------------------------------------------- canonical comparison
class _Canon(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.toks = []

    def _attrs(self, attrs):
        out = []
        for k, v in attrs:
            k = k.lower()
            if k == 'style':
                v = ';'.join(sorted(re.sub(r'\s*:\s*', ':', d.strip()).lower() for d in (v or '').split(';') if d.strip()))
            out.append((k, '' if v is None else v))
        return tuple(sorted(out))

    def handle_starttag(self, tag, attrs):
        self.toks.append(('<', tag, self._attrs(attrs)))

    def handle_startendtag(self, tag, attrs):
        self.toks.append(('<', tag, self._attrs(attrs)))
        if tag not in VOID:
            self.toks.append(('>', tag))

    def handle_endtag(self, tag):
        if tag not in VOID:
            self.toks.append(('>', tag))

    def handle_data(self, data):
        if self.toks and self.toks[-1][0] == 't':
            self.toks[-1] = ('t', self.toks[-1][1] + data)
        else:
            self.toks.append(('t', data))

    def handle_comment(self, data):
        pass


def canonical(s, drop_comments=True):
    c = _Canon()
    c.feed(s or '')
    c.close()
    return c.toks


def first_difference(a, b):
    ta, tb = canonical(a), canonical(b)
    for i, (x, y) in enumerate(zip(ta, tb)):
        if x != y:
            return dict(index=i, expected=x, actual=y)
    if len(ta) != len(tb):
        return dict(index=min(len(ta), len(tb)), expected=ta[len(tb):len(tb) + 1], actual=tb[len(ta):len(ta) + 1])
    return None
