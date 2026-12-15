const {Context} = require('cordis')
const root = new Context()

// Cordis stays in the host. Plugins only see the versioned desktop bridge.
exports.activate = async function activate() {
  const fiber = root.plugin(() => {})
  await fiber
  let closing
  return {
    own(dispose) {
      fiber.ctx.effect(() => dispose)
    },
    dispose() {
      return closing ??= fiber.dispose()
    }
  }
}
