// Page view counter (GoatCounter, free and cookie-free).
// count.js (loaded in index.html) records the visit; this shows the total.
// If the counter can't be read, the line just stays hidden.
(function () {
  var el = document.getElementById('views');
  if (!el) return;
  fetch('https://oseanography.goatcounter.com/counter/TOTAL.json')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (d && d.count) {
        el.textContent = d.count + ' page views';
        el.hidden = false;
      }
    })
    .catch(function () {});
})();
