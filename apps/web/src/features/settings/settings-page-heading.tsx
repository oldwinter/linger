export function SettingsPageHeading({
  description,
  title,
}: {
  description?: string;
  title: string;
}) {
  return (
    <header>
      <h1 className="text-2xl text-app-ink">{title}</h1>
      {description ? (
        <p className="mt-1.5 text-sm text-app-muted">{description}</p>
      ) : null}
    </header>
  );
}
