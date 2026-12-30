import { writeFileSync } from 'node:fs'

/**
 * Stands in for inup where the counts matter. Without a terminal it looks a package up, asks for the
 * advisories in these rounds and reports. In one it starts in this order, draws a list that the lab
 * reads as loaded, and quits at a key.
 */
export function standIn(
  file: string,
  { rounds = [1], starts = ['lookup', 'screen', 'check'], ms = 0 } = {},
  before = ''
): string {
  writeFileSync(
    file,
    `const fs = require('node:fs')
     const http = require('node:http')
     // Where the project names no registry too.
     const registry = process.env.INUP_LAB_ORIGIN
     let rounds = ${JSON.stringify(rounds)}
     ${before}
     const ask = (path, body) => new Promise((done) =>
       http.request(registry + '/' + path, { method: body ? 'POST' : 'GET' }, (answer) =>
         answer.resume().on('end', done)).end(body))
     const audit = async () => {
       for (const together of rounds) {
         await Promise.all(Array.from({ length: together }, () =>
           ask('-/npm/v1/security/advisories/bulk', '{}')))
       }
     }
     const steps = {
       lookup: () => ask('react'),
       screen: () => process.stdout.write('\\x1b[?1049h\\x1b[H  inup\\r\\n  all 1  Audit off'),
       check: () => fetch('https://registry.npmjs.org/inup/latest').then((answer) => answer.text()),
     }
     ;(async () => {
       if (!process.stdout.isTTY) {
         await ask('react')
         await audit()
         // From here: what Node's own start took is more on a slower computer.
         const from = process.cpuUsage().user
         while (process.cpuUsage().user - from < ${ms * 1000});
         console.log(JSON.stringify({ summary: { total: 1, failed: 0, auditFailed: 0 } }))
         return
       }
       for (const step of ${JSON.stringify(starts)}) await steps[step]()
       await audit()
       process.stdin.setRawMode(true)
       process.stdin.on('data', () => process.exit(0))
     })()`
  )
  return file
}
