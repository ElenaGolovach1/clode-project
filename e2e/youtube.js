// Поддельный плеер YouTube для проверок: методы, состояния и странности настоящего (developers.google.com/youtube/iframe_api_reference), но без сети.
// Человек «нажимает» через fake.press(), fake.pauseVideo(), fake.seekTo(). Настройки — в окне страницы: tubeBlocked (браузер не даёт запускать без нажатия), tubeAd (реклама перед роликом, мс), tubeLag (через сколько мс слушается перемотки).
window.YT = {
  Player: class {
    constructor(id, { videoId, playerVars, events }) {
      Object.assign(this, { id: videoId, events, state: -1, t: playerVars.start || 0, at: 0 });
      const frame = document.createElement('iframe');
      document.getElementById(id).replaceWith(frame);
      window.fake = this;
      setTimeout(() => events.onReady({ target: this }), 50);
    }
    set(state, t = this.getCurrentTime()) { Object.assign(this, { state, t, at: Date.now() }); }
    getPlayerState() { return this.state; }
    getDuration() { return this.adTime ? 15 : this.state === -1 ? 0 : 600; } // до запуска длина неизвестна
    getCurrentTime() { return this.adTime ? 1 : this.t + (this.state === 1 ? (Date.now() - this.at) / 1000 : 0); }
    getVideoData() { return { video_id: this.id, title: this.state === -1 ? '' : `Ролик ${this.id}` }; } // и название тоже
    press() {
      this.wish = 1;
      if (this.state !== -1 || !top.tubeAd) return this.set(1);
      this.ad = true;
      setTimeout(() => { this.ad = false; this.set(1); }, top.tubeAd);
    }
    playVideo() {
      if (this.ad) return; // на рекламе команды не действуют
      if (this.state === -1 && top.tubeBlocked) setTimeout(() => this.events.onAutoplayBlocked());
      else this.press();
    }
    pauseVideo() {
      if (this.ad) return;
      this.wish = 2;
      this.set(2);
    }
    next(id) { this.id = id; this.set(1, 0); } // человек выбрал в плеере другой ролик
    seekTo(t) {
      if (this.adTime) return;
      if (this.state !== 2) this.wish = 1; // не на паузе — после перемотки играет, даже если ещё не запускали или уже досмотрели
      const lag = top.tubeLag || 0;
      clearTimeout(this.jump);
      this.jump = setTimeout(() => {
        this.set(2, t); // и на миг показывает паузу, потом загрузку
        setTimeout(() => this.set(3, t), 150);
        setTimeout(() => this.set(this.wish, t), 250);
      }, lag);
    }
    midroll(ms) { // реклама посреди ролика: сам ролик «на паузе»
      this.set(2);
      this.ad = true;
      setTimeout(() => { this.ad = false; this.set(1); }, ms);
    }
    leak(ms) { // хуже: плеер отдаёт время и длину рекламы вместо ролика
      const t = this.getCurrentTime();
      this.adTime = true;
      setTimeout(() => { this.adTime = false; this.set(1, t); }, ms);
    }
  },
};
onYouTubeIframeAPIReady();
