"use client";

/** Local browser handoff and starter prompts for the public product tour. */
import { useState } from "react";
import { Check, Copy, RotateCcw, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { Button } from "../ui/button";
import { BotAvatar, suggestedAvatar } from "../bot-avatar";

const rows = ["A", "B", "C", "D"];
const taken = ["A1", "A2", "A5", "B3", "B4", "C1", "D5", "D6"];

/** The pretend cinema never reserves seats or contacts an external site. */
export function Cinema({ bot }: { bot: string }) {
  const [control, setControl] = useState<"bot" | "you" | "done">("bot");
  const [seats, choose] = useState(["C3", "C4"]);
  const yours = control === "you";
  function select(id: string) {
    choose(chosen => chosen.includes(id) ? chosen.filter(seat => seat !== id) : [...chosen.slice(-1), id]);
  }
  // Stay inside the demo frame instead of portalling over the landing page.
  return <Dialog.Content className="tour-screen">
    <header>
      <Dialog.Title>{bot}’s screen</Dialog.Title>
      <Dialog.Description aria-live="polite">
        {control === "bot" ? "I found C3 and C4. Take control to change seats." : yours ?
          "Pick two seats, then hand the browser back." :
          "I’ve added " + seats.join(" and ") + " to Saturday’s plan. Nothing booked."}
      </Dialog.Description>
      <Dialog.Close aria-label="Close bot screen"><X size={19}/></Dialog.Close>
    </header>
    <div className="cinema">
      <div className="cinema-window">
        <div className="cinema-show">
          <strong>Midnight at the Marigold</strong>
          <span>Saturday · 7 pm · Screen 2</span>
          <svg viewBox="0 0 300 26" fill="none" strokeWidth="2" aria-hidden>
            <path d="M3 17Q148-8 297 17L296 23Q151 1 4 24Z" fill="var(--butter)"/>
          </svg>
          <div className="cinema-seats" role="group" aria-label="Choose two seats">
            {rows.flatMap(row => Array.from({length: 6}, (_, col) => {
              const id = row + (col+1);
              return <button key={id} aria-label={"Seat " + id} aria-pressed={seats.includes(id)}
                disabled={!yours || taken.includes(id)} data-taken={taken.includes(id)} onClick={() => select(id)}>
                <span>{taken.includes(id) ? <X size={13}/> : id}</span>
              </button>;
            }))}
          </div>
        </div>
        <div className="cinema-stub"><span>Demo only</span><strong aria-live="polite">{seats.length === 2 ? seats.join(" + ") : seats.length ? seats[0] + " + pick one" : "Pick two seats"}</strong></div>
      </div>
    </div>
    <footer>
      <span>{yours ? "You have control" : "Bot has control"}</span>
      {control === "done" ?
        <Button onClick={() => { choose(["C3", "C4"]); setControl("bot"); }}><RotateCcw/> Replay</Button> :
        <Button disabled={seats.length !== 2} onClick={() => setControl(yours ? "done" : "you")}>{yours ? "Hand back" : "Take control"}</Button>}
      <Dialog.Close asChild><Button variant="outline">Close browser</Button></Dialog.Close>
    </footer>
  </Dialog.Content>;
}

const ideas = [
  { category: "Work", avatar: 0, name: "Work buddy", prompts: [
    ["Find the right openings", "Every Monday, check the careers pages I shared. List new remote design roles in India with the application link and one reason each fits my portfolio."],
    ["Walk into a meeting prepared", "Check my next Google Calendar event and find the last launch meeting notes in Notion. Pull out decisions we’ve made, questions still open and who needs to be in the room."],
    ["Keep tabs on competitors", "Every Friday, compare the public pricing pages of these three products. Draft a Slack update with changes since last week and a link to each page."],
  ] },
  { category: "Home", avatar: 3, name: "Home helper", prompts: [
    ["Catch a quiet price increase", "Look at these two photos of my internet bills. Compare the recurring charges and flag any new fees with the exact line from the bill."],
    ["Make dinner from leftovers", "Look at this photo of my fridge. Suggest three vegetarian dinners that take under half an hour. List anything I need to buy."],
    ["Get ahead of renewals", "Track renewal dates in my subscriptions sheet. Each Friday, check which ones are due in the next two weeks and draft a reminder for my calendar."],
  ] },
  { category: "Weekends", avatar: 1, name: "Weekend planner", prompts: [
    ["Watch for cancellations", "Check the studio’s booking page every morning for two places in the Saturday wheel class. Leave the booking link here when two spots open."],
    ["Build a rainy-day plan", "Find two indoor places near Indiranagar open on Sunday after 3 pm. Include prices and the nearest metro stop. We’ll have a six-year-old with us."],
    ["Plan a trip without a car", "Compare Friday trains to Mysuru after work. I want to arrive before 10 pm. Send the departure times, fares and a link to check availability."],
  ] },
  { category: "Learning", avatar: 4, name: "Reading buddy", prompts: [
    ["Make a reading hour count", "Pick three articles from my Notion reading list for my Sunday reading hour. Give me one sentence on why each is worth my time."],
    ["Practise on the way to work", "Every weekday at 8 am, give me a short Spanish conversation for a real situation. Wait for my answer and explain one thing I can improve."],
    ["Check both sides of a claim", "Find the original study behind this headline and a critique from a different source. Link both and explain what the headline leaves out."],
  ] },
] as const;

/** Ready-to-use prompts, with selectable text if clipboard access is unavailable. */
export function PromptBook() {
  const [index, setIndex] = useState(0);
  const [status, setStatus] = useState("");
  const group = ideas[index];
  return <section id="ideas" className="prompt-book home-section">
    <div>
      <h2>What would you hand off?</h2>
      <p>Borrow a prompt for your own bot. Swap in your town, your timetable or the page you keep refreshing.</p>
      <div className="prompt-tabs" role="group" aria-label="Use case categories">
        {ideas.map(({category}, i) => <button key={category} aria-pressed={index === i}
          onClick={() => { setIndex(i); setStatus(""); }}>{category}</button>)}
      </div>
    </div>
    <div className="prompt-page">
      <div><BotAvatar avatar={suggestedAvatar(group.avatar)} size={52}/> {group.name}</div>
      {group.prompts.map(([title, prompt]) => <article key={title}>
        <h3>{title}</h3>
        <p>{prompt}</p>
        <button aria-label={"Copy prompt for " + title} onClick={async () => {
          try {
            await navigator.clipboard.writeText(prompt);
            setStatus(title);
          } catch { setStatus("manual"); }
        }}>{status === title ? <><Check size={16}/> Copied</> : <><Copy size={16}/> Copy prompt</>}</button>
      </article>)}
      <span role="status">{status === "manual" ? "Select the prompt text above to copy it." : status && <span className="sr-only">Prompt copied</span>}</span>
    </div>
  </section>;
}
