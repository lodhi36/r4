const test = require('node:test');
const assert = require('node:assert/strict');
const { getRiderPolicyReply } = require('../utils/riderSupportPolicy');

test('returns the rider benefits answer before generic delivery intents can match', () => {
  const reply = getRiderPolicyReply('Delivery partner ke liye Rideup ke benefits kya hain?', 'hinglish');

  assert.match(reply, /lifetime 0% commission/);
  assert.match(reply, /free AI courses/);
  assert.match(reply, /₹10 per kilometre tak/);
  assert.match(reply, /guaranteed nahi/);
});

test('uses approved founder and 0% commission responses', () => {
  const founderReply = getRiderPolicyReply('Where does the company founder work?', 'english');
  const revenueReply = getRiderPolicyReply('How does the company earn with 0% commission?', 'english');

  assert.match(founderReply, /Rideup \/ Ride Hub platform/);
  assert.doesNotMatch(founderReply, /Zomato|competitor/i);
  assert.match(revenueReply, /merchant deals, subscriptions, and future services/);
});

test('answers rider policy questions in the detected language and leaves unknown questions unmatched', () => {
  assert.match(
    getRiderPolicyReply('Kya mujhe free insurance milta hai?', 'hinglish'),
    /free insurance provide nahi karta/
  );
  assert.match(
    getRiderPolicyReply('मुझे कौन से documents चाहिए?', 'hindi'),
    /आधार कार्ड, पैन कार्ड/
  );
  assert.equal(getRiderPolicyReply('My map is showing the wrong road', 'english'), null);
});
