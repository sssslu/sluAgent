// 목록을 새로 받는 일(모델 순위 · 만들기 목록)을 감싸서, 안 되면 저절로 다시 해 본다.
//   하나도 못 받았으면 1 · 5 · 20분 뒤에, 일부만 받았으면 waits(분) 뒤에 — 한 번에 몇 MB 를 받으므로, 늘 실패하는 소스가 있으면 점점 뜸하게.
//   예전에는 다음 갱신이 몇 시간 뒤여서, 앱을 켤 때 와이파이가 몇 초 늦게 붙기만 해도 "갱신하지 못했습니다"가 종일 남았다.
//   again(job, { partial(받은 것) → 일부만인가, waits }) → { run({ auto }), planned(), stop() }
//     job({ auto }) 는 받은 것을 돌려준다. auto: 사용자가 누른 것이 아니다. planned: 다시 하기로 해 둔 때가 있는가
function again(job, { partial, waits }) {
  let timer = null;
  let fails = 0; // 잇달아 하나도 못 받은 수
  let parts = 0; // 잇달아 일부만 받은 수
  let over = false;
  const nth = (list, n) => list[Math.min(n, list.length - 1)];
  async function run({ auto = false } = {}) {
    over = false; // 멈춘 뒤에도 앱이 계속 돌면(업데이트 설치 프로그램을 띄우지 못했을 때) 다시 부를 때부터 되살아난다
    clearTimeout(timer);
    timer = null;
    let wait = 0;
    try {
      const got = await job({ auto });
      fails = 0;
      if (partial(got)) wait = nth(waits, parts++);
      else parts = 0;
      return got;
    } catch (e) {
      wait = nth([1, 5, 20], fails++);
      throw e;
    } finally {
      clearTimeout(timer); // 두 곳에서 함께 불렀으면(타이머 + 단추) 하나만 남긴다
      timer = wait && !over ? setTimeout(() => run({ auto: true }).catch(() => {}), wait * 60000) : null;
    }
  }
  const stop = () => {
    over = true;
    clearTimeout(timer);
    timer = null;
  };
  return { run, planned: () => !!timer, stop };
}

module.exports = { again };
