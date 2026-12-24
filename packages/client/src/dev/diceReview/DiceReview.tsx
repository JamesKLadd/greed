import type { DieValue } from "@greed/core";
import { Die } from "../../components/Die.js";
import { DICE_SKINS, TABLE_THEMES, diceSkinVars } from "../../game/cosmetics.js";

const VALUES: DieValue[] = [1, 2, 3, 4, 5, 6];

/**
 * Dev-only (?dice-review): every shaped skin, resting and scoring, on the table
 * felt — a scoring die's pips must read on its own colours, and the gold
 * skins are where a lit pip on a light body goes missing. Each die carries
 * data attributes so a script can screenshot one face against another: the
 * 2 and the 3, like the 4 and the 5, differ only by the centre pip, which isolates it.
 */
export default function DiceReview() {
  const shaped = DICE_SKINS.filter((s) => s.shape && s.shape !== "cube");
  const felt = TABLE_THEMES[0].vars as Record<string, string>;
  return (
    <main
      style={{
        padding: 16,
        background: felt["--felt-1"] ?? "#1d5c45",
        color: "#fff",
        fontFamily: "sans-serif",
      }}
    >
      <h1 style={{ fontSize: 18 }}>Shaped dice: resting and scoring</h1>
      {shaped.map((skin) => (
        <section key={skin.id} style={{ marginBottom: 12 }}>
          <h2 style={{ fontSize: 13, margin: "6px 0" }}>{skin.id}</h2>
          <div style={{ display: "flex", gap: 14, ...diceSkinVars(skin) }}>
            {[false, true].map((locked) =>
              VALUES.map((v) => (
                <span
                  key={`${locked}-${v}`}
                  data-skin={skin.id}
                  data-locked={locked ? "1" : "0"}
                  data-value={v}
                  style={{ display: "inline-block", padding: 8 }}
                >
                  <Die value={v} size={72} dimensional locked={locked} />
                </span>
              )),
            )}
          </div>
        </section>
      ))}
    </main>
  );
}
