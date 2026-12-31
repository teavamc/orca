#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t child_pid = 0;

static void forward_sig(int sig) {
  pid_t p = (pid_t)child_pid;
  if (p > 0) {
    kill(p, sig);
  }
}

int main(int argc, char **argv) {
  pid_t pid = fork();
  if (pid < 0) {
    perror("fork");
    return 127;
  }
  if (pid == 0) {
    char **nargv = (char **)calloc((size_t)(argc + 2), sizeof(char *));
    if (!nargv) _exit(127);
    nargv[0] = (char *)NODE_BIN;
    nargv[1] = (char *)SCRIPT_PATH;
    for (int i = 1; i < argc; i++) {
      nargv[i + 1] = argv[i];
    }
    nargv[argc + 1] = NULL;
    execv(NODE_BIN, nargv);
    perror("execv");
    _exit(127);
  }
  child_pid = pid;
  struct sigaction sa;
  sa.sa_handler = forward_sig;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno == EINTR) continue;
    return 1;
  }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}
