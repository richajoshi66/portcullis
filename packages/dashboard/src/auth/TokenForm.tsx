import { useId, useState, type SyntheticEvent } from "react";

interface Props {
  readonly onSubmit: (token: string) => void;
  /** Why the user is here again, such as a refused token. */
  readonly notice: string | null;
}

export function TokenForm({ onSubmit, notice }: Props) {
  const [value, setValue] = useState("");
  const inputId = useId();
  const hintId = useId();
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const token = value.trim();
    if (token !== "") {
      onSubmit(token);
    }
  };
  return (
    <main className="signin">
      <h1>Portcullis</h1>
      {notice !== null && (
        <p className="notice" role="alert">
          {notice}
        </p>
      )}
      <form onSubmit={submit}>
        <label htmlFor={inputId}>Admin token</label>
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          aria-describedby={hintId}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <p id={hintId} className="hint">
          A bearer token with the admin role. It is kept in this browser tab only and sent only to
          this gateway.
        </p>
        <button type="submit" disabled={value.trim() === ""}>
          Open the live feed
        </button>
      </form>
    </main>
  );
}
