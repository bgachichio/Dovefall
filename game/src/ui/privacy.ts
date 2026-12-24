// If the Worker's schema, a retention period in budget.js or the visit counter
// changes, this changes with it.
export const PRIVACY = [
  'We keep your name, scores, streaks, best flights, hearts, when you played, and a random number for this phone. This runs the leaderboard and your account. Your name, scores and streaks are public there. No law makes you share any of it, and any made-up name will do.',
  'We never ask for your email, phone number or location. No adverts, and nothing is sold.',
  'Cloudflare hosts the game in Western Europe, encrypted on the way, and sees your internet address. Paystack handles payments; we keep the amount, date, reference and pay code for 400 days. Our own counter notes screens, taps and time spent under a random number, never your name.',
  'You can see, correct, object to or delete your data. Delete it in Settings, or email Brian Gachichio Karanja in Nairobi. Backups clear within 7 days, and payment records stay without anything that points to you. You can also complain to Kenya\'s Data Protection Commissioner.',
] as const;
