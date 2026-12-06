/**
 * think-strip · Client 半部
 *
 * 只做一件事：把「展开后的思考正文」渲染成一张卡片（thinking card）。
 * 挂点：`conversation.chat.reasoning.body`（single 槽，官方 priority 100，
 * 用更小的 priority 覆盖它），因此保留 DSH 原生的折叠行、shimmer 摘要与展开交互。
 *
 * 不引入任何第三方库，bundle 只有几 KB，不会加剧 "Loading plugins"。
 */
window.__ModuleLoader__.load({
  id: 'think-strip',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var S = {
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: 10,
        padding: '10px 12px',
        margin: '4px 0',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      },
      head: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        fontSize: 11,
        color: 'var(--dsw-alias-label-tertiary)',
        letterSpacing: 0.2,
      },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '1px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
      },
      running: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      },
      dot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        background: 'currentColor',
        opacity: 0.7,
        animation: 'think-strip-pulse 1.1s ease-in-out infinite',
      },
      body: {
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        fontSize: 12.5,
        lineHeight: 1.65,
        color: 'var(--dsw-alias-label-secondary)',
        maxHeight: '46vh',
        overflowY: 'auto',
        paddingRight: 4,
      },
      foot: {
        fontSize: 10.5,
        color: 'var(--dsw-alias-label-tertiary)',
        opacity: 0.75,
      },
    }

    function usePulseStyle() {
      React.useEffect(function () {
        var id = 'think-strip-pulse-style'
        if (typeof document === 'undefined' || document.getElementById(id) !== null) return undefined
        var style = document.createElement('style')
        style.id = id
        style.textContent = '@keyframes think-strip-pulse{0%,100%{opacity:.25;transform:scale(.85)}50%{opacity:.9;transform:scale(1)}}'
        document.head.appendChild(style)
        return function () {
          var node = document.getElementById(id)
          if (node !== null) node.remove()
        }
      }, [])
    }

    /** 展开后的思考正文：一张卡片。 */
    function ThinkingCard(props) {
      usePulseStyle()
      var raw = typeof props.rawText === 'string' ? props.rawText : ''
      var text = typeof props.text === 'string' ? props.text : raw
      var running = props.running === true
      var chars = text.length
      var lines = text.length === 0 ? 0 : text.split('\n').length

      return h('div', { style: S.card, 'data-think-strip-card': true },
        h('div', { style: S.head },
          h('span', { style: S.chip }, '思考内容'),
          h('span', null, chars + ' 字 · ' + lines + ' 行'),
          running
            ? h('span', { style: Object.assign({}, S.running, { marginLeft: 'auto' }) }, h('span', { style: S.dot }), '生成中')
            : h('span', { style: Object.assign({}, S.foot, { marginLeft: 'auto' }) }, '已结束')),
        h('div', { style: S.body }, text === '' ? '（无可显示的思考内容）' : text),
        text !== raw && raw.length > 0
          ? h('div', { style: S.foot }, '已由 think-strip 从正文中剥离并转投 reasoning 通道')
          : null,
      )
    }

    function apply(ctx) {
      var slots = ctx.get('slots')
      if (!slots) return
      // priority < 100 才会覆盖官方 reasoning body 渲染器
      var dispose = slots.register(
        { name: 'conversation.chat.reasoning.body', id: 'think-strip-card', priority: 90 },
        ThinkingCard,
      )
      if (typeof ctx.effect === 'function') ctx.effect(function () { return dispose }, 'think-strip: reasoning card')
      else if (typeof dispose === 'function') ctx.on('dispose', dispose)
    }

    exports.name = 'think-strip'
    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})