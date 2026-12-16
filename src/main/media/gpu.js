// GPU(또는 CPU · RAM) 교대: 한 번에 한 엔진만 모델을 올려 둔다.
// 대화 모델, 이미지 · 영상 엔진, 소리 엔진이 같은 메모리를 쓰므로, 한쪽이 일을 시작하기 전에 다른 쪽을 비운다.
// 다른 쪽이 일하는 중이면 기다리지 않고 그 사실을 알린다(둘을 같이 돌리면 메모리가 넘쳐 둘 다 느려지거나 죽는다).
const parties = new Map(); // 이름 -> { busy(): 일하는 중인가, release(): 메모리를 비운다, busyText }

function register(name, party) {
  parties.set(name, party);
}

// name 이 메모리를 쓰려고 한다: 나머지가 한가하면 비우고, 일하는 중이면 code: 'busy' 인 오류를 던진다
async function claim(name) {
  for (const [n, p] of parties) {
    if (n === name) continue;
    if (p.busy()) throw Object.assign(new Error(p.busyText), { code: 'busy', who: n });
  }
  for (const [n, p] of parties) {
    if (n === name) continue;
    await p.release();
  }
}

const anyBusy = () => [...parties.entries()].filter(([, p]) => p.busy()).map(([n]) => n);

module.exports = { register, claim, anyBusy };
