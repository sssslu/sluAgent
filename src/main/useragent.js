// 바깥에 보내는 요청에 적는 앱 이름(Hugging Face · GitHub · LMArena · 웹 검색 공용)
const { version } = require('../../package.json');

module.exports = { UA: `sluAgent/${version} (local desktop app)` };
