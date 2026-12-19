// Sets the chosen theme before anything is drawn, so that no page begins in the other one (AC-U20).
// The app comes later than the first picture. It is a file, because no page may run a script that is
// written in it (AC-A25). The app takes the choice and the name of its place from here.
{
  const { dataset } = document.documentElement;
  try {
    const theme = localStorage.getItem(dataset.themeKey);
    if (theme === "light" || theme === "dark") dataset.theme = theme;
  } catch {
    // A browser that blocks the data of sites stays with the system (AC-U47).
  }
}
