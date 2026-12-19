const path = require('node:path')
const backend = require('../electron/backend.cjs')

require('./server.cjs').run({
  root: path.resolve(__dirname, '..'),
  start: ctx => backend.start({ ...ctx, generation: 2 })
})
