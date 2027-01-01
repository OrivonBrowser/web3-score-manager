const form = document.getElementById("form");
const problem = document.getElementById("problem");
const input = document.getElementById("password");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  problem.textContent = "";
  try {
    const res = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: input.value }) });
    if (res.ok) return location.replace("/");
    if (res.status === 429) {
      const wait = Math.ceil(Number(res.headers.get("retry-after") ?? 60) / 60);
      problem.textContent = `Too many wrong tries. Wait ${wait} min and try again.`;
    } else problem.textContent = "That password is not right.";
    input.select();
  } catch {
    problem.textContent = "The panel cannot be reached. Check your connection.";
  }
});
