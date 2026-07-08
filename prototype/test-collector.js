// Node 层冒烟测试：不启动 Electron，直接跑 Collector 验证三个 adapter + 状态机 + 定价。
const { Collector } = require('../src/main/collector');
const c = new Collector({ enabled: { claude: true, codex: true, opencode: true } });
console.time('poll');
c.pollOnce(); // 第一次建立 offset/prevStatus
const { sessions, summary } = c.pollOnce();
console.timeEnd('poll');
console.log('\n=== summary ===');
console.log(JSON.stringify(summary));
console.log('\n=== sessions (前 15，按注意力优先排序) ===');
const byProv = {};
for (const s of sessions) byProv[s.provider] = (byProv[s.provider] || 0) + 1;
console.log('各 Provider 会话数:', JSON.stringify(byProv));
for (const s of sessions.slice(0, 15)) {
  console.log(
    `[${s.provider.padEnd(8)}] ${s.status.padEnd(8)} ${(s.projectName || '').slice(0, 24).padEnd(24)} ` +
      `${s.silentSec}s前  $${s.costUsd.toFixed(2)}  ${(s.summary || '').replace(/\n/g, ' ').slice(0, 40)}`
  );
}
