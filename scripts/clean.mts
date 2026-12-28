import { rmSync } from 'node:fs'

rmSync(new URL('../lib', import.meta.url), { recursive: true, force: true })
rmSync(new URL('../node_modules/.cache/dsh-devwork', import.meta.url), { recursive: true, force: true })
