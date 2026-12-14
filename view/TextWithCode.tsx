/** Shows text whose `backticked` parts are commands, as the error messages written for the agent mark them. */
export function TextWithCode({ text }: { text: string }) {
  const parts = text.split("`");
  const backticksPair = parts.length % 2 === 1;
  if (!backticksPair) return <>{text}</>;
  return <>{parts.map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))}</>;
}
