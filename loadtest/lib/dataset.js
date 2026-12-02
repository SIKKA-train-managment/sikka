// Deterministic, realistic SIKKA data generator.
// Self-contained on purpose (no closure/require use): the browser test injects it into the
// page with Function.prototype.toString(), and the Node scaling test calls it directly.
// Shapes match data.js: reservations {id, passenger, train, date, seat, status},
// passengers {id, name, nid, phone, email}.
function generateDataset(reservationCount, seed) {
  var a = seed >>> 0;
  function rnd() {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  var pick = function (arr) { return arr[Math.floor(rnd() * arr.length)]; };
  var first = ['Fatima', 'Ahmad', 'Sara', 'Waad', 'Layan', 'Ghada', 'Hasan', 'Noura', 'Khalid', 'Omar', 'Reem', 'Yousef', 'Lama', 'Faisal', 'Maha', 'Saud', 'Hanan', 'Turki', 'Dana', 'Majed'];
  var last = ['Khaldi', 'Fahad', 'Hamad', 'Ahmed', 'Faisal', 'Ibrahem', 'Alotaibi', 'Alqahtani', 'Alharbi', 'Alsubaie', 'Aldosari', 'Alshehri', 'Almutairi', 'Alzahrani'];
  var routes = ['RIYADH TO JEDDAH', 'JEDDAH TO RIYADH', 'RIYADH TO DAMMAM', 'DAMMAM TO RIYADH', 'JEDDAH TO MAKKAH', 'MAKKAH TO JEDDAH', 'RIYADH TO MAKKAH', 'DAMMAM TO JEDDAH'];
  var passengerCount = Math.max(2, Math.floor(reservationCount / 4)); // ~4 bookings per passenger
  var passengers = [], i;
  for (i = 0; i < passengerCount; i++) {
    var fn = pick(first), ln = pick(last);
    passengers.push({ id: i + 1, name: fn + ' ' + ln, nid: String(100000000 + i * 7), phone: '5' + String(10000000 + Math.floor(rnd() * 89999999)), email: (fn + '.' + ln + i + '@outlook.com').toLowerCase() });
  }
  var reservations = [];
  for (i = 0; i < reservationCount; i++) {
    var p = passengers[Math.floor(rnd() * passengerCount)];
    var day = 1 + Math.floor(rnd() * 28), month = 1 + Math.floor(rnd() * 12);
    reservations.push({
      id: '#BK-' + String(1000 + i).padStart(5, '0'),
      passenger: p.name, train: pick(routes),
      date: (day < 10 ? '0' : '') + day + '/' + (month < 10 ? '0' : '') + month + '/2026',
      seat: String.fromCharCode(65 + Math.floor(rnd() * 4)) + (1 + Math.floor(rnd() * 40)),
      status: rnd() < 0.85 ? 'Confirmed' : 'Cancelled'
    });
  }
  return { reservations: reservations, passengers: passengers };
}
module.exports = { generateDataset };
